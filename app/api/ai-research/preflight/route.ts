import { NextRequest, NextResponse } from 'next/server';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';
import { getGeminiResearchPreflight, RESEARCH_GEMINI_MODELS } from '../../../../lib/gemini-preflight';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  const cycleId = Number(request.nextUrl.searchParams.get('cycleId'));
  const preferredModel = request.nextUrl.searchParams.get('preferredModel') ?? undefined;

  if (!Number.isSafeInteger(cycleId) || cycleId <= 0) {
    return NextResponse.json({ success: false, error: '올바른 cycleId가 필요합니다.' }, { status: 400 });
  }
  if (preferredModel && !RESEARCH_GEMINI_MODELS.includes(preferredModel as typeof RESEARCH_GEMINI_MODELS[number])) {
    return NextResponse.json({ success: false, error: '지원하지 않는 Gemini 모델입니다.' }, { status: 400 });
  }

  try {
    const result = await getGeminiResearchPreflight(cycleId, preferredModel);
    return NextResponse.json({ success: true, preflight: result });
  } catch (error) {
    console.error('[ai-research-preflight] Check failed:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : '재개 전 점검에 실패했습니다.',
    }, { status: 500 });
  }
}
