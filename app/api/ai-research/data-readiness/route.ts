import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../../lib/research-auth';
import { getResearchDataReadiness } from '../../../../../lib/research-data-readiness';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_TIMEFRAMES = ['1H', '4H', '1D'] as const;

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  const timeframe = (request.nextUrl.searchParams.get('timeframe') ?? '1H').toUpperCase();
  if (!ALLOWED_TIMEFRAMES.includes(timeframe as (typeof ALLOWED_TIMEFRAMES)[number])) {
    return NextResponse.json(
      { success: false, message: '지원하지 않는 시간봉입니다. 1H, 4H, 1D 중 선택하세요.' },
      { status: 400 },
    );
  }

  try {
    const readiness = await getResearchDataReadiness(getDatabase(), 'BTC-USDT', timeframe);
    return NextResponse.json({
      success: true,
      message: readiness.ready
        ? '새 연구를 시작할 수 있는 데이터 상태입니다.'
        : '데이터 준비가 완료되지 않았습니다. 연구 시작이 차단됩니다.',
      readiness,
    });
  } catch (error) {
    console.error('AI research data readiness check failed:', error);
    return NextResponse.json(
      {
        success: false,
        message: '연구 데이터 준비 상태를 확인하지 못했습니다.',
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
