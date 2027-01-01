
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { getResearchDataReadiness } from '../../../../lib/research-data-readiness';

import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_TIMEFRAMES = ['1H', '4H', '1D'];

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const body = await request.json();

    const cycleName =
      typeof body.cycleName === 'string'
        ? body.cycleName.trim()
        : '';

    const instrument =
      typeof body.instrument === 'string'
        ? body.instrument.trim().toUpperCase()
        : 'BTC-USDT';

    const timeframe =
      typeof body.timeframe === 'string'
        ? body.timeframe.trim().toUpperCase()
        : '1H';

    const suppliedResearchConfig =
      body.researchConfig &&
      typeof body.researchConfig === 'object' &&
      !Array.isArray(body.researchConfig)
        ? body.researchConfig
        : {};
    if (!cycleName || cycleName.length > 100) {
      return NextResponse.json(
        {
          success: false,
          message: '연구 이름은 1~100자로 입력해야 합니다.',
        },
        { status: 400 }
      );
    }

    if (instrument !== 'BTC-USDT') {
      return NextResponse.json(
        {
          success: false,
          message: '현재는 BTC-USDT만 지원합니다.',
        },
        { status: 400 }
      );
    }

    if (!ALLOWED_TIMEFRAMES.includes(timeframe)) {
      return NextResponse.json(
        {
          success: false,
          message: '지원하지 않는 시간봉입니다. 1H, 4H, 1D 중 선택하세요.',
        },
        { status: 400 }
      );
    }

    const sql = getDatabase();
    const readiness = await getResearchDataReadiness(sql, instrument, timeframe);

    if (!readiness.ready) {
      return NextResponse.json(
        {
          success: false,
          message: '데이터 준비가 완료되지 않아 새 연구 사이클 생성을 차단했습니다.',
          readiness,
        },
        { status: 422 },
      );
    }

    const requestedCandidateCount = suppliedResearchConfig.candidateCount === undefined
      ? 8
      : Number(suppliedResearchConfig.candidateCount);

    if (
      !Number.isInteger(requestedCandidateCount) ||
      requestedCandidateCount < 6 ||
      requestedCandidateCount > 48
    ) {
      return NextResponse.json(
        { success: false, message: '세대별 후보 수는 6~48 사이의 정수여야 합니다.' },
        { status: 400 },
      );
    }

    const researchConfig = {
      ...suppliedResearchConfig,
      candidateCount: requestedCandidateCount,
      researchArchitectureVersion: 7,
      strategyGenerationMethod: 'GEMINI_PRIMARY',
      candidateEvidenceContext: 'ALL_GENERATIONS_TRAIN_AND_VALIDATION',
      localTemplateFallback: false,
      regimeClassifierVersion: 'ema-rsi-atr-v2-p75',
      regimeResearch: {
        requiredTargetTrends: ['UPTREND', 'DOWNTREND', 'SIDEWAYS'],
        requiredVolatilityRegimes: ['HIGH', 'NORMAL'],
        targetRegimeRequired: true,
        entryFilter: 'TARGET_REGIME_ONLY',
        existingPositionsMayExitOutsideTargetRegime: true,
      },
      dataSnapshot: {
        candleCount: readiness.candleCount,
        oldestCandleTime: readiness.oldestCandleTime,
        latestCandleTime: readiness.latestCandleTime,
        gapCount: readiness.gapCount,
        indicatorCoveragePct: readiness.indicatorCoveragePct,
        regimeCoveragePct: readiness.regimeCoveragePct,
        capturedAt: new Date().toISOString(),
      },
    };

    const rows = await sql`
      INSERT INTO ai_research_cycles (
        cycle_name,
        instrument,
        timeframe,
        status,
        research_config,
        total_candidates,
        completed_candidates,
        started_at,
        completed_at,
        created_at
      )
      VALUES (
        ${cycleName},
        ${instrument},
        ${timeframe},
        'CREATED',
        ${JSON.stringify(researchConfig)}::jsonb,
        0,
        0,
        NULL,
        NULL,
        NOW()
      )
      RETURNING
        id,
        cycle_name,
        instrument,
        timeframe,
        status,
        research_config,
        total_candidates,
        completed_candidates,
        created_at
    `;

    if (!rows || rows.length === 0) {
      throw new Error('연구 사이클 생성 결과가 반환되지 않았습니다.');
    }

    return NextResponse.json({
      success: true,
      message: 'AI 연구 사이클이 생성되었습니다.',
      cycle: rows[0],
    });
  } catch (error) {
    console.error('AI research cycle creation failed:', error);

    return NextResponse.json(
      {
        success: false,
        message: 'AI 연구 사이클 생성에 실패했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
