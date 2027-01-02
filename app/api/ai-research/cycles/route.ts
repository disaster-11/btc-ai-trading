
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { getResearchDataReadiness, getResearchDatasetFingerprint } from '../../../../lib/research-data-readiness';
import { REGIME_CLASSIFIER_VERSION } from '../../../../lib/regime-classifier-version';
import { createResearchProtocolManifest, RESEARCH_CANDIDATES_PER_GENERATION } from '../../../../lib/research-protocol';

import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_TIMEFRAMES = ['1H', '4H', '1D'];

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const sql = getDatabase();
    const rows = await sql`
      SELECT id
      FROM ai_research_cycles
      ORDER BY id DESC
      LIMIT 1
    `;
    const latestCycleId = rows.length > 0 ? Number(rows[0].id) : null;
    return NextResponse.json({
      success: true,
      latestCycleId,
      hasResearch: latestCycleId !== null,
    });
  } catch (error) {
    console.error('Latest AI research cycle lookup failed:', error);
    return NextResponse.json(
      { success: false, message: '최신 연구번호를 조회하지 못했습니다.' },
      { status: 500 },
    );
  }
}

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

    const datasetFingerprint = await getResearchDatasetFingerprint(sql, instrument, timeframe, readiness.latestCandleTime as number);
    if (datasetFingerprint.rowCount !== readiness.candleCount || !/^[a-f0-9]{32}$/.test(datasetFingerprint.fingerprint)) {
      return NextResponse.json({ success: false, message: '연구 데이터 스냅샷 지문을 생성하지 못했습니다. 데이터를 확인한 뒤 다시 시도하세요.' }, { status: 422 });
    }

    const researchConfig = {
      ...suppliedResearchConfig,
      candidateCount: RESEARCH_CANDIDATES_PER_GENERATION,
      researchArchitectureVersion: 8,
      researchProtocol: createResearchProtocolManifest({
        createdAt: new Date().toISOString(),
        codeRevision: process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GITHUB_SHA ?? null,
      }),
      strategyGenerationMethod: 'GEMINI_PRIMARY',
      candidateEvidenceContext: 'ALL_GENERATIONS_TRAIN_AND_VALIDATION',
      localTemplateFallback: false,
      regimeClassifierVersion: REGIME_CLASSIFIER_VERSION,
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
        fingerprintAlgorithm: 'md5-row-jsonb-v1',
        fingerprint: datasetFingerprint.fingerprint,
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
