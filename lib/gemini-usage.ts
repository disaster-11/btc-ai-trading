import { getDatabase } from './db';

// Hard ceiling for newly tracked Gemini HTTP attempts in one research cycle.
// Retries count because each retry is another provider request.
export const MAX_GEMINI_REQUESTS_PER_CYCLE = 10;

export async function recordGeminiResearchRequest(cycleId: string, model = 'unknown'): Promise<number> {
  const sql = getDatabase();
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
    WHERE ai_research_gemini_usage.request_count < ${MAX_GEMINI_REQUESTS_PER_CYCLE}
    RETURNING request_count
  `;

  if (rows.length === 0) {
    throw new Error(
      `이번 연구의 Gemini 안전 호출 상한(${MAX_GEMINI_REQUESTS_PER_CYCLE}회)에 도달했습니다. 추가 API 요청은 차단했습니다.`,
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
    await sql\`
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
    \`;
    const rows = await sql\`
      INSERT INTO ai_research_gemini_request_logs (cycle_id, model, status)
      VALUES (\${cycleId}, \${model}, 'PENDING')
      RETURNING id
    \`;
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
      ? options.errorMessage.replace(/https?:\\/\\/[^\\s]+/gi, '[URL]').slice(0, 500)
      : null;
    await sql\`
      UPDATE ai_research_gemini_request_logs
      SET
        status = \${status},
        completed_at = NOW(),
        duration_ms = \${Math.max(0, Date.now() - startedAt)},
        http_status = \${options.httpStatus ?? null},
        error_message = \${safeError}
      WHERE id = \${logId}
    \`;
  } catch (error) {
    console.warn('[gemini-usage] Could not finish request log; continuing.', error);
  }
}
