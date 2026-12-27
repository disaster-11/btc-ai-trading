import { getDatabase } from './db';

// Hard ceiling for newly tracked Gemini HTTP attempts in one research cycle.
// Retries count because each retry is another provider request.
export const MAX_GEMINI_REQUESTS_PER_CYCLE = 10;

export async function recordGeminiResearchRequest(cycleId: string): Promise<number> {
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

  return Number(rows[0].request_count);
}
