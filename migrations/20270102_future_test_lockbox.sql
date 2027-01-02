-- Future-only independent TEST lockbox.
-- Applied to a temporary Neon branch first; production migration is separate.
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
  timeframe VARCHAR(8) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'FROZEN'
    CHECK (status IN ('FROZEN','WAITING_FOR_DATA','READY','RUNNING','COMPLETED','FAILED')),
  frozen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  freeze_candle_time BIGINT NOT NULL,
  expected_candle_count INTEGER NOT NULL DEFAULT 1000 CHECK (expected_candle_count = 1000),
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
    (dataset_fingerprint ~ '^[a-f0-9]{32}$' AND dataset_start_time IS NOT NULL AND dataset_end_time IS NOT NULL AND dataset_candle_count = expected_candle_count)
  )
);

CREATE TABLE ai_research_lockbox_candidates (
  id BIGSERIAL PRIMARY KEY,
  lockbox_id BIGINT NOT NULL REFERENCES ai_research_lockboxes(id),
  candidate_id BIGINT NOT NULL UNIQUE REFERENCES ai_strategy_candidates(id),
  strategy_snapshot JSONB NOT NULL,
  strategy_fingerprint VARCHAR(32) NOT NULL,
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
