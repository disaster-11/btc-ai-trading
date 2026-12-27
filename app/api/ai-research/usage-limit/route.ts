import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { setGeminiRequestLimit } from '../../../../lib/gemini-usage';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ success: false, error: '요청 데이터가 올바르지 않습니다.' }, { status: 400 });
    }
    const input = body as Record<string, unknown>;
    const cycleId = Number(input.cycleId);
    const maxRequests = Number(input.maxRequests);
    if (!Number.isSafeInteger(cycleId) || cycleId <= 0) {
      return NextResponse.json({ success: false, error: '올바른 연구 번호가 필요합니다.' }, { status: 400 });
    }
    if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 500) {
      return NextResponse.json({ success: false, error: '호출 상한은 1~500회 사이여야 합니다.' }, { status: 400 });
    }
    const sql = getDatabase();
    const rows = await sql`SELECT id FROM ai_research_cycles WHERE id = ${cycleId} LIMIT 1`;
    if (!rows.length) return NextResponse.json({ success: false, error: '연구 사이클을 찾을 수 없습니다.' }, { status: 404 });
    const usageRows = await sql`SELECT request_count FROM ai_research_gemini_usage WHERE cycle_id = ${String(cycleId)} LIMIT 1`;
    const used = Number(usageRows[0]?.request_count ?? 0);
    if (maxRequests < used) {
      return NextResponse.json({ success: false, error: `현재까지 ${used}회 사용했습니다. 호출 상한은 사용량 이상으로 설정해야 합니다.` }, { status: 400 });
    }
    const saved = await setGeminiRequestLimit(String(cycleId), maxRequests);
    return NextResponse.json({ success: true, cycleId, maxRequests: saved });
  } catch (error) {
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : '호출 상한을 저장하지 못했습니다.' }, { status: 500 });
  }
}
