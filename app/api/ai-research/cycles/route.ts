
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
      SELECT id, cycle_name, status, created_at
      FROM ai_research_cycles
      WHERE instrument = 'BTC-USDT'
      ORDER BY id DESC
      LIMIT 1
    `;
    return NextResponse.json({
      success: true,
      cycle: rows[0] ?? null,
      cycleId: rows[0] ? Number(rows[0].id) : null,
    });
  } catch (error) {
    console.error('Latest AI research cycle lookup failed:', error);
    return NextResponse.json(
      { success: false, error: '최신 연구 사이클을 조회하지 못했습니다.' },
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

    // Re-read the lockbox boundary immediately before persisting the cycle.
    // This closes the race where a lockbox is frozen after readiness captured
    // its boundary but before the cycle snapshot is inserted.
    const finalBoundaryRows = await sql`
      SELECT MIN(freeze_candle_time)::text AS research_data_end_time
      FROM ai_research_lockboxes
      WHERE instrument = ${instrument} AND timeframe = ${timeframe}
    `;
    const finalResearchDataEndTime = finalBoundaryRows[0]?.research_data_end_time == null
      ? null
      : Number(finalBoundaryRows[0].research_data_end_time);
    if (
      finalResearchDataEndTime !== null &&
      (readiness.latestCandleTime === null || readiness.latestCandleTime > finalResearchDataEndTime)
    ) {
      return NextResponse.json({
        success: false,
        message: '연구 데이터 준비 중 독립 TEST Lockbox 경계가 변경되었습니다. 최신 동결 경계를 다시 적용해 새 사이클을 생성하세요.',
        researchDataEndTime: finalResearchDataEndTime,
        attemptedLatestCandleTime: readiness.latestCandleTime,
      }, { status: 409 });
    }

    const suppliedContinuousContext =
      suppliedResearchConfig.continuousResearchContext &&
      typeof suppliedResearchConfig.continuousResearchContext === 'object' &&
      !Array.isArray(suppliedResearchConfig.continuousResearchContext)
        ? suppliedResearchConfig.continuousResearchContext as Record<string, unknown>
        : {};

    // Carry forward only TRAIN and VALIDATION evidence from the two most
    // recent completed cycles. Independent TEST / Lockbox results are never
    // queried here and therefore cannot influence future candidate generation.
    const empiricalEvidenceRows = await sql`
      WITH recent_cycles AS (
        SELECT id
        FROM ai_research_cycles
        WHERE instrument = ${instrument}
          AND timeframe = ${timeframe}
          AND status = 'COMPLETED'
        ORDER BY id DESC
        LIMIT 2
      ),
      candidate_evidence AS (
        SELECT
          c.cycle_id,
          c.parameters->'targetRegime' AS target_regime,
          train.metrics AS train_metrics,
          train.passed AS train_passed,
          train.rejection_reason AS train_rejection_reason,
          validation.metrics AS validation_metrics,
          validation.passed AS validation_passed,
          validation.rejection_reason AS validation_rejection_reason
        FROM ai_strategy_candidates c
        INNER JOIN recent_cycles rc ON rc.id = c.cycle_id
        LEFT JOIN LATERAL (
          SELECT metrics, passed, rejection_reason
          FROM ai_strategy_evaluations
          WHERE candidate_id = c.id
            AND dataset_role = 'TRAIN'
            AND evaluation_stage = 'TRAINING'
          ORDER BY created_at DESC
          LIMIT 1
        ) train ON TRUE
        LEFT JOIN LATERAL (
          SELECT metrics, passed, rejection_reason
          FROM ai_strategy_evaluations
          WHERE candidate_id = c.id
            AND dataset_role = 'VALIDATION'
            AND evaluation_stage = 'VALIDATION'
          ORDER BY created_at DESC
          LIMIT 1
        ) validation ON TRUE
      )
      SELECT
        cycle_id,
        COALESCE(target_regime->>'trend', 'UNKNOWN') AS trend,
        COALESCE(target_regime->>'volatility', 'UNKNOWN') AS volatility,
        COUNT(*)::int AS candidate_count,
        COUNT(*) FILTER (WHERE train_passed IS NOT NULL)::int AS train_evaluated,
        COUNT(*) FILTER (WHERE train_passed IS TRUE)::int AS train_passed,
        ROUND(AVG(NULLIF(train_metrics->>'profitFactor', '')::numeric), 3) AS avg_train_profit_factor,
        ROUND(AVG(NULLIF(train_metrics->>'totalReturnPct', '')::numeric), 3) AS avg_train_return_pct,
        ROUND(AVG(NULLIF(train_metrics->>'totalTrades', '')::numeric), 1) AS avg_train_trades,
        COUNT(*) FILTER (WHERE validation_passed IS NOT NULL)::int AS validation_evaluated,
        COUNT(*) FILTER (WHERE validation_passed IS TRUE)::int AS validation_passed,
        ROUND(AVG(NULLIF(validation_metrics->>'profitFactor', '')::numeric), 3) AS avg_validation_profit_factor,
        ROUND(AVG(NULLIF(validation_metrics->>'totalReturnPct', '')::numeric), 3) AS avg_validation_return_pct,
        ROUND(AVG(NULLIF(validation_metrics->>'totalTrades', '')::numeric), 1) AS avg_validation_trades,
        COALESCE(ARRAY_AGG(DISTINCT train_rejection_reason) FILTER (WHERE train_rejection_reason IS NOT NULL), ARRAY[]::text[]) AS train_failure_reasons,
        COALESCE(ARRAY_AGG(DISTINCT validation_rejection_reason) FILTER (WHERE validation_rejection_reason IS NOT NULL), ARRAY[]::text[]) AS validation_failure_reasons
      FROM candidate_evidence
      GROUP BY cycle_id, trend, volatility
      ORDER BY cycle_id DESC, trend, volatility
    `;

    const empiricalRegimeEvidence = empiricalEvidenceRows.map((row) => ({
      cycleId: Number(row.cycle_id),
      trend: String(row.trend),
      volatility: String(row.volatility),
      candidateCount: Number(row.candidate_count ?? 0),
      trainEvaluated: Number(row.train_evaluated ?? 0),
      trainPassed: Number(row.train_passed ?? 0),
      avgTrainProfitFactor: row.avg_train_profit_factor == null ? null : Number(row.avg_train_profit_factor),
      avgTrainReturnPct: row.avg_train_return_pct == null ? null : Number(row.avg_train_return_pct),
      avgTrainTrades: row.avg_train_trades == null ? null : Number(row.avg_train_trades),
      validationEvaluated: Number(row.validation_evaluated ?? 0),
      validationPassed: Number(row.validation_passed ?? 0),
      avgValidationProfitFactor: row.avg_validation_profit_factor == null ? null : Number(row.avg_validation_profit_factor),
      avgValidationReturnPct: row.avg_validation_return_pct == null ? null : Number(row.avg_validation_return_pct),
      avgValidationTrades: row.avg_validation_trades == null ? null : Number(row.avg_validation_trades),
      trainFailureReasons: Array.isArray(row.train_failure_reasons) ? row.train_failure_reasons : [],
      validationFailureReasons: Array.isArray(row.validation_failure_reasons) ? row.validation_failure_reasons : [],
    }));

    const continuousResearchContext = {
      ...suppliedContinuousContext,
      empiricalRegimeEvidence,
      empiricalEvidenceSourceCycles: [...new Set(empiricalRegimeEvidence.map((item) => item.cycleId))],
      empiricalEvidenceScope: 'TRAIN_AND_VALIDATION_ONLY',
      independentTestIncluded: false,
      empiricalEvidenceInstruction:
        '레짐별 TRAIN/VALIDATION 성과와 실패 사유를 비교해 다음 후보의 진입 가설을 개선한다. 높은 거래 빈도와 낮은 PF/음수 수익이 함께 나타나면 거래 비용·횡보 휩쏘 가능성을 검토하고 독립적인 진입 메커니즘을 탐색한다. 표본 부족은 임계값 완화로 해결하지 않는다. 평가 기준을 낮추지 않으며 독립 TEST/Lockbox 결과는 학습에 사용하지 않는다.',
    };

    const researchConfig = {
      ...suppliedResearchConfig,
      continuousResearchContext,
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
        latestObservedCandleTime: readiness.latestObservedCandleTime,
        researchDataEndTime: readiness.researchDataEndTime,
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
