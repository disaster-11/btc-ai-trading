import { getDatabase } from './db';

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
    DO UPDATE SET request_count = ai_research_gemini_usage.request_count + 1, updated_at = NOW()
    RETURNING request_count
  `;
  return Number(rows[0]?.request_count ?? 0);
}
