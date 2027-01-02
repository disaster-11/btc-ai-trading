-- Future-only independent TEST lockbox.
-- Apply to an isolated Neon branch first. Never apply to production before the
-- application workflow and its verification suite are complete.
ALTER TABLE ai_strategy_candidates
  DROP CONSTRAINT IF EXISTS ai_strategy_candidates_status_check;

ALTER TABLE ai_strategy_candidates
  ADD CONSTRAINT ai_strategy_candidates_status_check
  CHECK (status IN (
    'GENERATED',
    'TESTING',
    'AWAITING_FUTURE_TEST',
    'PASSED',
    'REJECTED',
    'PAPER_TRADING',
    'ARCHIVED'
  ));

CREATE TABLE ai_research_lockboxes (
  id BIGSERIAL PRIMARY KEY,
  cycle_id BIGINT NOT NULL UNIQUE REFERENCES ai_research_cycles(id),
  instrument VARCHAR(32) NOT NULL,
  timeframe VARCHAR(8) NOT NULL CHECK (timeframe IN ('1H','4H','1D')),
  protocol_version VARCHAR(64) NOT NULL,
  code_revision VARCHAR(64),
  status VARCHAR(24) NOT NULL DEFAULT 'WAITING_FOR_DATA'
    CHECK (status IN ('FROZEN','WAITING_FOR_DATA','READY','RUNNING','COMPLETED','FAILED')),
  frozen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  freeze_candle_time BIGINT NOT NULL,
  candidate_count INTEGER NOT NULL CHECK (candidate_count > 0),
  dataset_start_time BIGINT,
  dataset_end_time BIGINT,
  dataset_candle_count INTEGER,
  dataset_fingerprint VARCHAR(32),
  locked_until TIMESTAMPTZ,
  last_error TEXT,
  executed_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (dataset_fingerprint IS NULL AND dataset_start_time IS NULL AND dataset_end_time IS NULL AND dataset_candle_count IS NULL)
    OR
    (dataset_fingerprint ~ '^[a-f0-9]{32}$'
      AND dataset_start_time IS NOT NULL
      AND dataset_end_time IS NOT NULL
      AND dataset_candle_count >= 3)
  )
);

CREATE TABLE ai_research_lockbox_candidates (
  id BIGSERIAL PRIMARY KEY,
  lockbox_id BIGINT NOT NULL REFERENCES ai_research_lockboxes(id),
  candidate_id BIGINT NOT NULL UNIQUE REFERENCES ai_strategy_candidates(id),
  strategy_snapshot JSONB NOT NULL,
  strategy_fingerprint VARCHAR(32) NOT NULL CHECK (strategy_fingerprint ~ '^[a-f0-9]{32}$'),
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','COMPLETED')),
  evaluation_id BIGINT REFERENCES ai_strategy_evaluations(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE(lockbox_id, candidate_id)
);

CREATE INDEX idx_research_lockboxes_status
  ON ai_research_lockboxes(status, locked_until);
CREATE INDEX idx_lockbox_candidates_pending
  ON ai_research_lockbox_candidates(lockbox_id, status, id);
CREATE UNIQUE INDEX idx_future_lockbox_evaluation_idempotency
  ON ai_strategy_evaluations(candidate_id,
    (evaluation_config->>'lockboxId'),
    (evaluation_config->>'datasetFingerprint'))
  WHERE dataset_role='TEST' AND evaluation_stage='FUTURE_LOCKBOX_TEST';

-- Freeze identity and candidate definitions cannot be rewritten after creation.
CREATE OR REPLACE FUNCTION protect_research_lockbox_snapshot()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME = 'ai_research_lockbox_candidates' THEN
    IF (SELECT COUNT(*) FROM ai_research_lockbox_candidates WHERE lockbox_id = NEW.lockbox_id)
      >= (SELECT candidate_count FROM ai_research_lockboxes WHERE id = NEW.lockbox_id) THEN
      RAISE EXCEPTION 'Frozen lockbox candidate set is already complete';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM ai_research_lockboxes l
      JOIN ai_strategy_candidates c ON c.id = NEW.candidate_id
      WHERE l.id = NEW.lockbox_id AND c.cycle_id = l.cycle_id
    ) THEN
      RAISE EXCEPTION 'Candidate does not belong to the frozen research cycle';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Research lockbox records are immutable and cannot be deleted';
  END IF;
  IF TG_TABLE_NAME = 'ai_research_lockboxes' THEN
    IF NEW.cycle_id IS DISTINCT FROM OLD.cycle_id
      OR NEW.instrument IS DISTINCT FROM OLD.instrument
      OR NEW.timeframe IS DISTINCT FROM OLD.timeframe
      OR NEW.protocol_version IS DISTINCT FROM OLD.protocol_version
      OR NEW.code_revision IS DISTINCT FROM OLD.code_revision
      OR NEW.frozen_at IS DISTINCT FROM OLD.frozen_at
      OR NEW.freeze_candle_time IS DISTINCT FROM OLD.freeze_candle_time
      OR NEW.candidate_count IS DISTINCT FROM OLD.candidate_count
      OR (OLD.dataset_fingerprint IS NOT NULL AND (
        NEW.dataset_start_time IS DISTINCT FROM OLD.dataset_start_time
        OR NEW.dataset_end_time IS DISTINCT FROM OLD.dataset_end_time
        OR NEW.dataset_candle_count IS DISTINCT FROM OLD.dataset_candle_count
        OR NEW.dataset_fingerprint IS DISTINCT FROM OLD.dataset_fingerprint
      )) THEN
      RAISE EXCEPTION 'Frozen lockbox identity cannot be changed';
    END IF;
  ELSIF TG_TABLE_NAME = 'ai_research_lockbox_candidates' THEN
    IF NEW.lockbox_id IS DISTINCT FROM OLD.lockbox_id
      OR NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
      OR NEW.strategy_snapshot IS DISTINCT FROM OLD.strategy_snapshot
      OR NEW.strategy_fingerprint IS DISTINCT FROM OLD.strategy_fingerprint THEN
      RAISE EXCEPTION 'Frozen candidate snapshot cannot be changed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_protect_research_lockboxes
BEFORE UPDATE OR DELETE ON ai_research_lockboxes
FOR EACH ROW EXECUTE FUNCTION protect_research_lockbox_snapshot();
CREATE TRIGGER trg_protect_research_lockbox_candidates
BEFORE INSERT OR UPDATE OR DELETE ON ai_research_lockbox_candidates
FOR EACH ROW EXECUTE FUNCTION protect_research_lockbox_snapshot();
