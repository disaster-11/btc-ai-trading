import { getDatabase } from './db';

// Per-cycle request budget. Failed attempts and fallbacks count because each is a real provider request.
export const DEFAULT_GEMINI_REQUEST_LIMIT = 50;
export const MIN_GEMINI_REQUEST_LIMIT = 1;
export const MAX_GEMINI_REQUEST_LIMIT = 500;

export async function getGeminiRequestLimit(cycleId: string): Promise<number> {
  const sql = getDatabase();
  await sql`
    CREATE TABLE IF NOT EXISTS ai_research_gemini_limits (
      cycle_id TEXT PRIMARY KEY,
      max_requests INTEGER NOT NULL DEFAULT ${DEFAULT_GEMINI_REQUEST_LIMIT},
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (max_requests BETWEEN ${MIN_GEMINI_REQUEST_LIMIT} AND ${MAX_GEMINI_REQUEST_LIMIT})
    )
  `;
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
  const sql = getDatabase();
  await sql`
    CREATE TABLE IF NOT EXISTS ai_research_gemini_limits (
      cycle_id TEXT PRIMARY KEY,
      max_requests INTEGER NOT NULL DEFAULT ${DEFAULT_GEMINI_REQUEST_LIMIT},
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (max_requests BETWEEN ${MIN_GEMINI_REQUEST_LIMIT} AND ${MAX_GEMINI_REQUEST_LIMIT})
    )
  `;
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
