import { getDatabase } from './db';

// Per-cycle request budget. Failed attempts and fallbacks count because each is a real provider request.
export const DEFAULT_GEMINI_REQUEST_LIMIT = 50;
export const MIN_GEMINI_REQUEST_LIMIT = 1;
export const MAX_GEMINI_REQUEST_LIMIT = 500;

let limitsTableReady: Promise<void> | null = null;
async function ensureGeminiLimitTable() {
  if (!limitsTableReady) {
    const sql = getDatabase();
    limitsTableReady = sql`\n      CREATE TABLE IF NOT EXISTS ai_research_gemini_limits (\n        cycle_id TEXT PRIMARY KEY,\n        max_requests INTEGER NOT NULL DEFAULT 50,\n        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n        CHECK (max_requests BETWEEN 1 AND 500)\n      )\n    `.then(() => undefined).catch((error) => { limitsTableReady = null; throw error; });
  }
  await limitsTableReady;
}

export async function getGeminiRequestLimit(cycleId: string): Promise<number> {
  await ensureGeminiLimitTable();
  const sql = getDatabase();
  const rows = await sql`
    SELECT max_requests FROM ai_research_gemini_limits WHERE cycle_id = ${cycleId} LIMIT 1
  `;
  return Math.min(MAX_GEMINI_REQUEST_LIMIT, Math.max(MIN_GEMINI_REQUEST_LIMIT,
    Number(rows[0]?.max_requests ?? DEFAULT_GEMINI_REQUEST_LIMIT)));
}

export async function setGeminiRequestLimit(cycleId: string, requested: number): Promise<number> {
  const limit = Math.floor(requested);
  if (!Number.isInteger(limit) || limit < MIN_GEMINI_REQUEST_LIMIT || limit > MAX_GEMINI_REQUEST_LIMIT) {
    throw new Error(`호출 상한은 ${MIN_GEMINI_REQUEST_LIMIT}~${MAX_GEMINI_REQUEST_LIMIT}회 사이여야 합니다.`);
  }
  await ensureGeminiLimitTable();
  const sql = getDatabase();
  await sql`
    INSERT INTO ai_research_gemini_limits (cycle_id, max_requests, updated_at)
    VALUES (${cycleId}, ${limit}, NOW())
    ON CONFLICT (cycle_id) DO UPDATE
    SET max_requests = EXCLUDED.max_requests, updated_at = NOW()
  `;
  return limit;
}

export async function recordGeminiResearchRequest(cycleId: string, model = 'unknown'): Promise<number> {
  const sql = getDatabase();
  const limit = await getGeminiRequestLimit(cycleId);
  await sql`
    CREATE TABLE IF NOT EXISTS ai_research_gemini_usage (
      cycle_id TEXT PRIMARY KEY,
      request_count INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  const rows = await sql`
    INSERT INTO ai_research_gemini_usage (cycle_id, request_count, updated_at)
    VALUES (${cycleId}, 1, NOW())
    ON CONFLICT (cycle_id)
    DO UPDATE SET
      request_count = ai_research_gemini_usage.request_count + 1,
      updated_at = NOW()
    WHERE ai_research_gemini_usage.request_count < ${limit}
    RETURNING request_count
  `;

  if (rows.length === 0) {
    throw new Error(
      `이번 연구의 Gemini 호출 상한(${limit}회)에 도달했습니다. 관리자 설정에서 상한을 높인 뒤 재개할 수 있습니다.`,
    );
  }

  await sql`
    CREATE TABLE IF NOT EXISTS ai_research_gemini_model_usage (
      cycle_id TEXT NOT NULL,
      model TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (cycle_id, model)
    )
  `;
  await sql`
    INSERT INTO ai_research_gemini_model_usage (cycle_id, model, request_count, updated_at)
    VALUES (${cycleId}, ${model}, 1, NOW())
    ON CONFLICT (cycle_id, model)
    DO UPDATE SET
      request_count = ai_research_gemini_model_usage.request_count + 1,
      updated_at = NOW()
  `;
  return Number(rows[0].request_count);
}


export type GeminiRequestLogStatus = 'PENDING' | 'SUCCESS' | 'FAILED';

export async function createGeminiRequestLog(cycleId: string, model: string): Promise<number | null> {
  try {
    const sql = getDatabase();
    await sql`
      CREATE TABLE IF NOT EXISTS ai_research_gemini_request_logs (
        id BIGSERIAL PRIMARY KEY,
        cycle_id TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        duration_ms INTEGER,
        http_status INTEGER,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
    const rows = await sql`
      INSERT INTO ai_research_gemini_request_logs (cycle_id, model, status)
      VALUES (${cycleId}, ${model}, 'PENDING')
      RETURNING id
    `;
    return rows.length ? Number(rows[0].id) : null;
  } catch (error) {
    console.warn('[gemini-usage] Could not create request log; continuing without telemetry.', error);
    return null;
  }
}

export async function finishGeminiRequestLog(
  logId: number | null,
  status: Exclude<GeminiRequestLogStatus, 'PENDING'>,
  startedAt: number,
  options: { httpStatus?: number | null; errorMessage?: string | null } = {},
): Promise<void> {
  if (logId === null) return;
  try {
    const sql = getDatabase();
    const safeError = options.errorMessage
      ? options.errorMessage.slice(0, 500)
      : null;
    await sql`
      UPDATE ai_research_gemini_request_logs
      SET
        status = ${status},
        completed_at = NOW(),
        duration_ms = ${Math.max(0, Date.now() - startedAt)},
        http_status = ${options.httpStatus ?? null},
        error_message = ${safeError}
      WHERE id = ${logId}
    `;
  } catch (error) {
    console.warn('[gemini-usage] Could not finish request log; continuing.', error);
  }
}


export type GeminiModelCooldown = { model: string; reason: string; cooldownUntil: string | null; dailyQuota: boolean };
let cooldownTableReady: Promise<void> | null = null;
async function ensureGeminiCooldownTable() {
  if (!cooldownTableReady) {
    const sql = getDatabase();
    cooldownTableReady = sql`
      CREATE TABLE IF NOT EXISTS ai_research_gemini_model_cooldowns (
        cycle_id TEXT NOT NULL,
        model TEXT NOT NULL,
        reason TEXT NOT NULL,
        cooldown_until TIMESTAMPTZ,
        daily_quota BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (cycle_id, model)
      )
    `.then(() => undefined).catch((error) => { cooldownTableReady = null; throw error; });
  }
  await cooldownTableReady;
}

export async function setGeminiModelCooldown(cycleId: string, model: string, reason: string, cooldownMs: number | null, dailyQuota = false): Promise<void> {
  await ensureGeminiCooldownTable();
  const sql = getDatabase();
  const effectiveCooldownMs = cooldownMs === null && dailyQuota ? 24 * 60 * 60_000 : cooldownMs;
  const until = effectiveCooldownMs === null ? null : new Date(Date.now() + Math.max(1_000, effectiveCooldownMs));
  await sql`
    INSERT INTO ai_research_gemini_model_cooldowns
      (cycle_id, model, reason, cooldown_until, daily_quota, updated_at)
    VALUES (${cycleId}, ${model}, ${reason.slice(0, 500)}, ${until}, ${dailyQuota}, NOW())
    ON CONFLICT (cycle_id, model) DO UPDATE SET
      reason = EXCLUDED.reason, cooldown_until = EXCLUDED.cooldown_until,
      daily_quota = EXCLUDED.daily_quota, updated_at = NOW()
  `;
}

export async function clearGeminiModelCooldown(cycleId: string, model: string): Promise<void> {
  await ensureGeminiCooldownTable();
  const sql = getDatabase();
  await sql`DELETE FROM ai_research_gemini_model_cooldowns WHERE cycle_id = ${cycleId} AND model = ${model}`;
}

async function backfillGeminiModelCooldownsFromLogs(cycleId: string): Promise<void> {
  const sql = getDatabase();
  // Reconstruct only still-active cooldowns from historical request logs.
  // A later successful request for the same model cancels an older failure.
  // The inferred expiry is anchored to the original failure timestamp, so
  // repeated status polling never extends a cooldown.
  try {
    await sql`
    WITH latest_failures AS (
      SELECT DISTINCT ON (failed.model)
        failed.cycle_id,
        failed.model,
        failed.http_status,
        failed.error_message,
        COALESCE(failed.completed_at, failed.started_at) AS failed_at
      FROM ai_research_gemini_request_logs failed
      WHERE failed.cycle_id = ${cycleId}
        AND failed.status = 'FAILED'
        AND NOT EXISTS (
          SELECT 1
          FROM ai_research_gemini_request_logs succeeded
          WHERE succeeded.cycle_id = failed.cycle_id
            AND succeeded.model = failed.model
            AND succeeded.status = 'SUCCESS'
            AND succeeded.started_at > failed.started_at
        )
      ORDER BY failed.model, failed.started_at DESC
    ),
    inferred AS (
      SELECT
        cycle_id,
        model,
        CASE
          WHEN http_status = 429 AND error_message ~* '(free.?tier|generate_content_free_tier_requests|per.?day|daily|quota exceeded)'
            THEN 'Google 무료 일일 한도 초과(과거 요청 기록 복원)'
          WHEN error_message ~* '(응답 시간이 초과|timed.?out|AbortError|ECONNRESET|fetch failed)'
            THEN 'Gemini 응답 시간 초과 또는 네트워크 오류(과거 요청 기록 복원)'
          WHEN http_status IN (502, 503)
            THEN 'Gemini 서버 혼잡(과거 요청 기록 복원)'
          ELSE NULL
        END AS reason,
        CASE
          WHEN http_status = 429 AND error_message ~* '(free.?tier|generate_content_free_tier_requests|per.?day|daily|quota exceeded)'
            THEN failed_at + INTERVAL '24 hours'
          WHEN error_message ~* '(응답 시간이 초과|timed.?out|AbortError|ECONNRESET|fetch failed)'
            THEN failed_at + INTERVAL '5 minutes'
          WHEN http_status IN (502, 503)
            THEN failed_at + INTERVAL '2 minutes'
          ELSE NULL
        END AS cooldown_until,
        (http_status = 429 AND error_message ~* '(free.?tier|generate_content_free_tier_requests|per.?day|daily|quota exceeded)') AS daily_quota
      FROM latest_failures
    )
    INSERT INTO ai_research_gemini_model_cooldowns
      (cycle_id, model, reason, cooldown_until, daily_quota, updated_at)
    SELECT cycle_id, model, reason, cooldown_until, daily_quota, NOW()
    FROM inferred
    WHERE reason IS NOT NULL AND cooldown_until > NOW()
    ON CONFLICT (cycle_id, model) DO UPDATE SET
      reason = EXCLUDED.reason,
      cooldown_until = EXCLUDED.cooldown_until,
      daily_quota = EXCLUDED.daily_quota,
      updated_at = NOW()
    WHERE ai_research_gemini_model_cooldowns.cooldown_until IS NULL
       OR ai_research_gemini_model_cooldowns.cooldown_until < EXCLUDED.cooldown_until
    `;
  } catch (error) {
    // Older cycles may not have request-log telemetry tables yet.
    console.warn('[gemini-usage] Could not backfill model cooldowns from request logs.', error);
  }
}

export async function getGeminiModelCooldowns(cycleId: string): Promise<GeminiModelCooldown[]> {
  await ensureGeminiCooldownTable();
  await backfillGeminiModelCooldownsFromLogs(cycleId);
  const sql = getDatabase();
  const rows = await sql`
    SELECT model, reason, cooldown_until, daily_quota
    FROM ai_research_gemini_model_cooldowns
    WHERE cycle_id = ${cycleId} AND cooldown_until > NOW()
    ORDER BY cooldown_until ASC NULLS LAST
  `;
  return rows.map((row) => ({
    model: String(row.model), reason: String(row.reason),
    cooldownUntil: row.cooldown_until ? new Date(row.cooldown_until).toISOString() : null,
    dailyQuota: Boolean(row.daily_quota),
  }));
}
