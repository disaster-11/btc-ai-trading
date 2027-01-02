
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { REGIME_CLASSIFIER_VERSION } from '../../../../lib/regime-classifier-version';
import { REGIME_CLASSIFIER_MARKER, STRATEGY_BACKTEST_CONFIG, STRATEGY_EVALUATION_CONFIG_VERSION, STRATEGY_EVALUATION_THRESHOLDS, createStrategyEvaluationConfig, isCurrentStrategyEvaluationConfig } from '../../../../lib/strategy-evaluation-config';
import { verifyResearchDatasetSnapshot } from '../../../../lib/research-data-readiness';
import { getChronologicalSplitBoundaries } from '../../../../lib/research-protocol';
import {
  validateStrategySpec,
  type StrategySpec,
} from '../../../../lib/strategy-spec';
import { runStrategyBacktest } from '../../../../lib/strategy-backtest-engine';
import {
  parseStrategyCandleRow,
  type StrategyCandleSnapshot,
} from '../../../../lib/strategy-market-data';

import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const BATCH_SIZE = 5000;
const MAX_CANDLES = 100000;
const MAX_CANDIDATES = 10;
const MAX_GENERATIONS = 6;

type CandidateRow = {
  id: string | number;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
};

type EvaluationMetrics = {
  totalReturnPct: number | null;
  maxDrawdownPct: number | null;
  winRate: number | null;
  profitFactor: number | null;
  totalTrades: number | null;
  totalFees: number | null;
  slippageCost: number | null;
  rawResult?: Record<string, unknown>;
  allMarketMetrics?: {
    totalReturnPct: number;
    maxDrawdownPct: number;
    totalTrades: number;
    profitFactor: number | null;
    entryRegimeBreakdown: Array<Record<string, unknown>>;
  };
};

type EvaluationOutcome = {
  passed: boolean;
  rejectionReason: string | null;
  metrics: EvaluationMetrics;
};

type EvaluationSummary = {
  candidateId: string;
  strategyName: string;
  strategyType: string;
  success: boolean;
  passed: boolean;
  rejectionReason: string | null;
  datasetRole: string;
  metrics?: EvaluationMetrics;
  errors?: string[];
};

function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(data, { status });
}

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function parsePositiveId(value: unknown): string | null {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
  ) {
    return String(value);
  }

  if (
    typeof value === 'string' &&
    /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value))
  ) {
    return value;
  }

  return null;
}

function reconstructStrategy(
  candidate: CandidateRow,
  cycleTimeframe: string,
): unknown {
  return {
    specVersion: candidate.parameters.specVersion,
    name: candidate.strategy_name,
    description: candidate.parameters.description,
    instrument: 'BTC-USDT',
    timeframe: cycleTimeframe,
    direction: candidate.parameters.direction,
    strategyType: candidate.strategy_type,
    hypothesis: candidate.hypothesis,
    targetRegime: candidate.parameters.targetRegime,
    entry: candidate.entry_rules,
    exit: candidate.exit_rules,
    risk: candidate.parameters.risk,
  };
}

function getMetric(
  result: Record<string, unknown>,
  keys: string[],
): number | null {
  for (const key of keys) {
    const value = result[key];

    if (
      typeof value === 'number' &&
      Number.isFinite(value)
    ) {
      return value;
    }
  }

  return null;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const numberValue = Number(value);

  return Number.isFinite(numberValue)
    ? numberValue
    : null;
}

function evaluateMetrics(
  result: Record<string, unknown>,
): EvaluationOutcome {
  const totalReturnPct = getMetric(result, [
    'totalReturnPct',
    'total_return_pct',
  ]);

  const maxDrawdownPct = getMetric(result, [
    'maxDrawdownPct',
    'max_drawdown_pct',
  ]);

  const winRate = getMetric(result, [
    'winRate',
    'winRatePct',
    'win_rate',
  ]);

  const profitFactor = getMetric(result, [
    'profitFactor',
    'profit_factor',
  ]);

  const totalTrades = getMetric(result, [
    'totalTrades',
    'tradeCount',
    'total_trades',
  ]);

  const totalFees = getMetric(result, [
    'totalFees',
    'total_fees',
  ]);

  const slippageCost = getMetric(result, [
    'slippageCost',
    'totalSlippageCost',
    'slippage_cost',
    'total_slippage_cost',
  ]);

  const metrics: EvaluationMetrics = {
    totalReturnPct,
    maxDrawdownPct,
    winRate,
    profitFactor,
    totalTrades,
    totalFees,
    slippageCost,
    rawResult: result,
  };

  const failures: string[] = [];

  if (totalReturnPct === null) {
    failures.push('총수익률을 확인할 수 없습니다.');
  }

  if (maxDrawdownPct === null) {
    failures.push('최대 낙폭을 확인할 수 없습니다.');
  }

  if (profitFactor === null) {
    failures.push('Profit Factor를 확인할 수 없습니다.');
  }

  if (totalTrades === null || totalTrades < STRATEGY_EVALUATION_THRESHOLDS.minimumTrades) {
    failures.push('거래 표본이 30회 미만입니다.');
  }

  if (
    maxDrawdownPct !== null &&
    Math.abs(maxDrawdownPct) > STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct
  ) {
    failures.push('최대 낙폭이 25%를 초과했습니다.');
  }

  if (
    profitFactor !== null &&
    profitFactor < STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor
  ) {
    failures.push('Profit Factor가 1.2 미만입니다.');
  }

  if (
    totalReturnPct !== null &&
    totalReturnPct <= STRATEGY_EVALUATION_THRESHOLDS.minimumReturnPctExclusive
  ) {
    failures.push('총수익률이 0 이하입니다.');
  }

  return {
    passed: failures.length === 0,
    rejectionReason:
      failures.length > 0 ? failures.join(' ') : null,
    metrics,
  };
}

function attachAllMarketMetrics(
  outcome: EvaluationOutcome,
  strategy: StrategySpec,
  candles: StrategyCandleSnapshot[],
): void {
  const baseline = runStrategyBacktest(strategy, candles, {
    ...STRATEGY_BACKTEST_CONFIG,
    applyTargetRegimeFilter: false,
  });
  if (!baseline.success) return;
  outcome.metrics.allMarketMetrics = {
    totalReturnPct: baseline.totalReturnPct,
    maxDrawdownPct: baseline.maxDrawdownPct,
    totalTrades: baseline.totalTrades,
    profitFactor: baseline.profitFactor,
    entryRegimeBreakdown: baseline.entryRegimeBreakdown,
  };
}

async function loadCandles(
  sql: ReturnType<typeof getDatabase>,
  instrument: string,
  timeframe: string,
  latestCandleTime?: number,
): Promise<{
  candles: StrategyCandleSnapshot[];
  totalRecords: number;
}> {
  const cutoff = latestCandleTime ?? Number.MAX_SAFE_INTEGER;
  const countResult = await sql`
    SELECT COUNT(*) AS total
    FROM market_candles c
    INNER JOIN candle_indicators i
      ON c.instrument = i.instrument
      AND c.timeframe = i.timeframe
      AND c.candle_time = i.candle_time
    WHERE c.instrument = ${instrument}
      AND c.timeframe = ${timeframe}
      AND c.confirmed = TRUE
      AND c.candle_time <= ${cutoff}
      AND EXISTS (
        SELECT 1 FROM market_regimes r
        WHERE r.instrument = c.instrument AND r.timeframe = c.timeframe
          AND r.candle_time = c.candle_time
          AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
      )
  `;

  const totalRecords = Number(countResult[0]?.total ?? 0);

  if (
    !Number.isSafeInteger(totalRecords) ||
    totalRecords < 3 ||
    totalRecords > MAX_CANDLES
  ) {
    throw new Error(
      `백테스트 데이터 수가 올바르지 않습니다. (${totalRecords}개)`,
    );
  }

  const candles: StrategyCandleSnapshot[] = [];
  let offset = 0;

  while (offset < totalRecords) {
    const rows = await sql`
      SELECT
        c.candle_time,
        c.open,
        c.high,
        c.low,
        c.close,
        c.volume,
        i.ema_20,
        i.ema_50,
        i.ema_200,
        i.rsi_14,
        i.macd,
        i.macd_signal,
        i.macd_histogram,
        i.atr_14,
        i.volume_sma_20,
        i.return_1,
        i.return_3,
        i.return_6,
        i.return_24,
        r.trend_regime,
        r.volatility_regime
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time
      INNER JOIN market_regimes r
        ON r.instrument = c.instrument
        AND r.timeframe = c.timeframe
        AND r.candle_time = c.candle_time
        AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
        AND c.candle_time <= ${cutoff}
      ORDER BY c.candle_time ASC
      LIMIT ${BATCH_SIZE}
      OFFSET ${offset}
    ` as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      const parsed = parseStrategyCandleRow(row);

      if (!parsed) {
        throw new Error(
          `캔들 데이터 변환에 실패했습니다. index=${offset}`,
        );
      }

      candles.push(parsed);
    }

    offset += rows.length;

    if (rows.length < BATCH_SIZE) {
      break;
    }
  }

  if (candles.length !== totalRecords) {
    throw new Error(
      `캔들 개수가 일치하지 않습니다. 예상=${totalRecords}, 조회=${candles.length}`,
    );
  }

  return { candles, totalRecords };
}

async function loadExistingEvaluation(
  sql: ReturnType<typeof getDatabase>,
  candidateId: string,
  stage: string,
): Promise<EvaluationOutcome | null> {
  const rows = await sql`
    SELECT
      total_return_pct,
      max_drawdown_pct,
      win_rate,
      profit_factor,
      total_trades,
      total_fees,
      slippage_cost,
      passed,
      rejection_reason,
      evaluation_config
    FROM ai_strategy_evaluations
    WHERE candidate_id = ${candidateId}
      AND evaluation_stage = ${stage}
      AND dataset_role = ${stage === 'TRAINING' ? 'TRAIN' : 'VALIDATION'}
      AND evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
      AND evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
    ORDER BY created_at DESC
    LIMIT 1
  `;

  if (rows.length === 0 || !isCurrentStrategyEvaluationConfig(rows[0].evaluation_config)) {
    return null;
  }

  const row = rows[0];

  return {
    passed: row.passed === true,
    rejectionReason:
      row.rejection_reason === null
        ? null
        : String(row.rejection_reason),
    metrics: {
      totalReturnPct: toNullableNumber(row.total_return_pct),
      maxDrawdownPct: toNullableNumber(row.max_drawdown_pct),
      winRate: toNullableNumber(row.win_rate),
      profitFactor: toNullableNumber(row.profit_factor),
      totalTrades: toNullableNumber(row.total_trades),
      totalFees: toNullableNumber(row.total_fees),
      slippageCost: toNullableNumber(row.slippage_cost),
    },
  };
}

async function saveEvaluation(
  sql: ReturnType<typeof getDatabase>,
  candidateId: string,
  stage: 'TRAINING' | 'VALIDATION',
  datasetRole: 'TRAIN' | 'VALIDATION',
  candles: StrategyCandleSnapshot[],
  strategy: StrategySpec,
  outcome: EvaluationOutcome,
) {
  await sql`
    INSERT INTO ai_strategy_evaluations (
      candidate_id,
      evaluation_stage,
      dataset_role,
      start_time,
      end_time,
      total_return_pct,
      max_drawdown_pct,
      win_rate,
      profit_factor,
      total_trades,
      total_fees,
      slippage_cost,
      passed,
      rejection_reason,
      metrics,
      evaluation_config,
      created_at
    )
    VALUES (
      ${candidateId},
      ${stage},
      ${datasetRole},
      ${candles[0].candleTime},
      ${candles[candles.length - 1].candleTime},
      ${outcome.metrics.totalReturnPct},
      ${outcome.metrics.maxDrawdownPct},
      ${outcome.metrics.winRate},
      ${outcome.metrics.profitFactor},
      ${outcome.metrics.totalTrades},
      ${outcome.metrics.totalFees},
      ${outcome.metrics.slippageCost},
      ${outcome.passed},
      ${outcome.rejectionReason},
      ${JSON.stringify(outcome.metrics)}::jsonb,
      ${JSON.stringify(createStrategyEvaluationConfig({
        targetRegime: strategy.targetRegime ?? null,
        regimeFilterApplied: Boolean(strategy.targetRegime),
        purpose: stage,
        minimumTrades: STRATEGY_EVALUATION_THRESHOLDS.minimumTrades,
        maximumDrawdownPct: STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct,
        minimumProfitFactor: STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor,
      }))}::jsonb,
      NOW()
    )
  `;
}

async function rejectCandidate(
  sql: ReturnType<typeof getDatabase>,
  candidateId: string,
  reason: string,
) {
  await sql`
    UPDATE ai_strategy_candidates
    SET
      status = 'REJECTED',
      rejection_reason = ${reason},
      updated_at = NOW()
    WHERE id = ${candidateId}
      AND status = 'GENERATED'
  `;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        { success: false, error: '요청 JSON이 올바르지 않습니다.' },
        400,
      );
    }

    if (
      !isRecord(body) ||
      Object.keys(body).some((key) => key !== 'cycleId')
    ) {
      return jsonResponse(
        { success: false, error: '요청 데이터 구조가 올바르지 않습니다.' },
        400,
      );
    }

    const cycleId = parsePositiveId(body.cycleId);

    if (!cycleId) {
      return jsonResponse(
        { success: false, error: '올바른 cycleId가 필요합니다.' },
        400,
      );
    }

    const sql = getDatabase();

    const cycles = await sql`
      SELECT id, instrument, timeframe, status, research_config
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return jsonResponse(
        { success: false, error: '연구 사이클을 찾을 수 없습니다.' },
        404,
      );
    }

    const cycle = cycles[0];
    const researchConfig = isRecord(cycle.research_config) ? cycle.research_config : {};
    const dataSnapshot = isRecord(researchConfig.dataSnapshot) ? researchConfig.dataSnapshot : {};
    const snapshotLatestCandleTime = Number(dataSnapshot.latestCandleTime);
    const architectureVersion = Number(researchConfig.researchArchitectureVersion ?? 1);
    if (architectureVersion < 8 || researchConfig.regimeClassifierVersion !== REGIME_CLASSIFIER_VERSION) {
      return jsonResponse({ success: false, error: '이전 연구 아키텍처 또는 레짐 분류기 버전의 사이클은 새 평가 파이프라인에서 재사용할 수 없습니다. 현재 분류기로 데이터 준비를 완료하고 새 사이클을 생성하세요.' }, 409);
    }
    if (!Number.isSafeInteger(snapshotLatestCandleTime) || snapshotLatestCandleTime <= 0) {
      return jsonResponse({ success: false, error: '연구 데이터 스냅샷이 없어 평가를 시작할 수 없습니다.' }, 422);
    }
    const snapshotCheck = await verifyResearchDatasetSnapshot(sql, String(cycle.instrument), String(cycle.timeframe), dataSnapshot);
    if (!snapshotCheck.valid) {
      return jsonResponse({ success: false, error: snapshotCheck.reason ?? '연구 데이터 스냅샷 검증에 실패했습니다.' }, 409);
    }

    if (
      cycle.instrument !== 'BTC-USDT' ||
      !['1H', '4H', '1D'].includes(String(cycle.timeframe))
    ) {
      return jsonResponse(
        { success: false, error: '지원하지 않는 연구 대상입니다.' },
        400,
      );
    }

    if (
      !['RUNNING', 'CREATED'].includes(String(cycle.status))
    ) {
      return jsonResponse(
        {
          success: false,
          error: `현재 사이클 상태에서는 평가할 수 없습니다: ${cycle.status}`,
        },
        409,
      );
    }

    // 자동 연구 실행 정보에서 현재 평가할 세대를 확인한다.
    const runs = await sql`
      SELECT current_generation, status
      FROM ai_research_runs
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;

    if (runs.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: '자동 연구 실행 정보가 없습니다. 자동 실행 API를 먼저 실행해 주세요.',
        },
        409,
      );
    }

    const generation = Number(runs[0].current_generation);

    if (
      !Number.isInteger(generation) ||
      generation < 1 ||
      generation > MAX_GENERATIONS
    ) {
      return jsonResponse(
        { success: false, error: '현재 연구 세대 정보가 올바르지 않습니다.' },
        409,
      );
    }

    // 현재 세대의 GENERATED 후보만 가져온다.
    const candidates = await sql`
      SELECT
        id,
        strategy_name,
        strategy_type,
        hypothesis,
        parameters,
        entry_rules,
        exit_rules
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND generation = ${generation}
        AND status = 'GENERATED'
      ORDER BY id ASC
      LIMIT ${MAX_CANDIDATES}
    ` as CandidateRow[];

    if (candidates.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: `${generation}세대에 평가할 전략 후보가 없습니다.`,
          cycleId,
          generation,
        },
        422,
      );
    }

    const timeframe = String(cycle.timeframe);

    const dataset = await loadCandles(
      sql,
      'BTC-USDT',
      timeframe,
      snapshotLatestCandleTime,
    );

    const totalCandles = dataset.candles.length;

    // Chronological split: 55% TRAIN, 25% VALIDATION, 20% untouched TEST.
    // A larger validation window gives regime-specific candidates more out-of-sample trades.
    const split = getChronologicalSplitBoundaries(totalCandles);
    const trainEnd = split.trainEnd;
    const validationEnd = split.validationEnd;

    const trainCandles = dataset.candles.slice(split.trainStart, split.trainEnd);
    const validationCandles = dataset.candles.slice(
      split.validationStart,
      split.validationEnd,
    );
    const testCandles = dataset.candles.slice(
      split.historicalHoldoutStart,
      split.historicalHoldoutEnd,
    );

    if (
      trainCandles.length < 100 ||
      validationCandles.length < 50 ||
      testCandles.length < 50
    ) {
      return jsonResponse(
        {
          success: false,
          error: '학습, 검증, 테스트 데이터가 충분하지 않습니다.',
          dataInfo: {
            totalCandles,
            train: trainCandles.length,
            validation: validationCandles.length,
            test: testCandles.length,
          },
        },
        422,
      );
    }

    const summaries: EvaluationSummary[] = [];

    for (const candidate of candidates) {
      const candidateId = String(candidate.id);

      const validation = validateStrategySpec(
        reconstructStrategy(candidate, timeframe),
      );

      if (!validation.valid || !validation.strategy) {
        const reason = validation.errors.join(' ');

        await rejectCandidate(sql, candidateId, reason);

        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: false,
          passed: false,
          rejectionReason: reason,
          datasetRole: 'TRAIN',
          errors: validation.errors,
        });

        continue;
      }

      const strategy: StrategySpec = validation.strategy;

      // 기존 TRAIN 평가가 있으면 재실행하지 않고 저장된 결과를 사용한다.
      let trainEvaluation = await loadExistingEvaluation(
        sql,
        candidateId,
        'TRAINING',
      );

      if (!trainEvaluation) {
        const trainResult = runStrategyBacktest(
          strategy,
          trainCandles,
          STRATEGY_BACKTEST_CONFIG,
        );

        if (!trainResult.success) {
          const reason = trainResult.errors.join(' ');

          await rejectCandidate(sql, candidateId, reason);

          summaries.push({
            candidateId,
            strategyName: candidate.strategy_name,
            strategyType: candidate.strategy_type,
            success: false,
            passed: false,
            rejectionReason: reason,
            datasetRole: 'TRAIN',
            errors: trainResult.errors,
          });

          continue;
        }

        trainEvaluation = evaluateMetrics(
          trainResult as unknown as Record<string, unknown>,
        );
        attachAllMarketMetrics(trainEvaluation, strategy, trainCandles);

        await saveEvaluation(
          sql,
          candidateId,
          'TRAINING',
          'TRAIN',
          trainCandles,
          strategy,
          trainEvaluation,
        );
      }

      if (!trainEvaluation.passed) {
        const reason =
          trainEvaluation.rejectionReason ?? '학습 단계 탈락';

        await rejectCandidate(sql, candidateId, reason);

        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: true,
          passed: false,
          rejectionReason: reason,
          datasetRole: 'TRAIN',
          metrics: trainEvaluation.metrics,
        });

        continue;
      }

      // TRAIN을 통과한 후보만 VALIDATION 평가를 진행한다.
      // 기존 VALIDATION 결과가 있으면 중복 실행하지 않는다.
      let validationEvaluation = await loadExistingEvaluation(
        sql,
        candidateId,
        'VALIDATION',
      );

      if (!validationEvaluation) {
        const validationResult = runStrategyBacktest(
          strategy,
          validationCandles,
          STRATEGY_BACKTEST_CONFIG,
        );

        if (!validationResult.success) {
          const reason = validationResult.errors.join(' ');

          await rejectCandidate(sql, candidateId, reason);

          summaries.push({
            candidateId,
            strategyName: candidate.strategy_name,
            strategyType: candidate.strategy_type,
            success: false,
            passed: false,
            rejectionReason: reason,
            datasetRole: 'VALIDATION',
            errors: validationResult.errors,
          });

          continue;
        }

        validationEvaluation = evaluateMetrics(
          validationResult as unknown as Record<string, unknown>,
        );
        attachAllMarketMetrics(validationEvaluation, strategy, validationCandles);

        await saveEvaluation(
          sql,
          candidateId,
          'VALIDATION',
          'VALIDATION',
          validationCandles,
          strategy,
          validationEvaluation,
        );
      }

      if (!validationEvaluation.passed) {
        const reason =
          validationEvaluation.rejectionReason ?? '검증 단계 탈락';

        await rejectCandidate(sql, candidateId, reason);

        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: true,
          passed: false,
          rejectionReason: reason,
          datasetRole: 'VALIDATION',
          metrics: validationEvaluation.metrics,
        });

        continue;
      }

      await sql`
        UPDATE ai_strategy_candidates
        SET
          status = 'TESTING',
          rejection_reason = NULL,
          updated_at = NOW()
        WHERE id = ${candidateId}
          AND status = 'GENERATED'
      `;

      summaries.push({
        candidateId,
        strategyName: candidate.strategy_name,
        strategyType: candidate.strategy_type,
        success: true,
        passed: true,
        rejectionReason: null,
        datasetRole: 'VALIDATION',
        metrics: validationEvaluation.metrics,
      });
    }

    const passedCount = summaries.filter(
      (item) => item.passed,
    ).length;

    // 현재 요청에서 처리한 수가 아니라 전체 사이클 완료 수를 계산한다.
    const completedRows = await sql`
      SELECT COUNT(*)::int AS count
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND status IN ('TESTING', 'PASSED', 'REJECTED')
    `;

    const completedCount = Number(
      completedRows[0]?.count ?? 0,
    );

    await sql`
      UPDATE ai_research_cycles
      SET completed_candidates = ${completedCount}
      WHERE id = ${cycleId}
    `;

    return jsonResponse({
      success: true,
      message: `${generation}세대 AI 전략 후보 평가가 완료되었습니다.`,
      cycleId,
      generation,
      dataInfo: {
        instrument: 'BTC-USDT',
        timeframe,
        totalCandles,
        trainCandles: trainCandles.length,
        validationCandles: validationCandles.length,
        testCandles: testCandles.length,
        testUsage: '최종 테스트 구간은 평가에 사용하지 않음',
        splitPct: { train: 55, validation: 25, independentTest: 20 },
      },
      config: {
        initialCapital: 10000,
        feeRatePct: 0.05,
        slippagePct: 0.02,
        dataSplitPct: { train: 55, validation: 25, independentTest: 20 },
        minimumTrades: STRATEGY_EVALUATION_THRESHOLDS.minimumTrades,
        maximumDrawdownPct: STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct,
        minimumProfitFactor: STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor,
        entryCooldownBars: STRATEGY_BACKTEST_CONFIG.entryCooldownBars,
        applyTargetRegimeFilter: true,
      },
      summary: {
        evaluated: summaries.length,
        passed: passedCount,
        rejected: summaries.length - passedCount,
        cycleCompletedCandidates: completedCount,
      },
      results: summaries,
      warnings: [
        '현재 세대 후보만 평가했습니다.',
        'TRAIN 평가 통과 후보만 VALIDATION 평가를 진행합니다.',
        '최종 테스트 구간은 이번 평가 및 전략 선별에 사용하지 않았습니다.',
        '기존 평가 결과가 있으면 중복 백테스트를 수행하지 않습니다.',
        '목표 레짐과 일치하는 구간에서만 신규 진입하며, 청산 후 4개 봉 재진입 대기를 적용합니다.',
        '현재 백테스트 엔진에는 펀딩비, 강제청산, 최소 주문 수량 및 상세 유동성 모델이 반영되지 않았습니다.',
        '백테스트 통과는 미래 수익을 보장하지 않습니다.',
        '현재 단계는 연구용 평가이며 실거래를 실행하지 않습니다.',
      ],
    });
  } catch (error) {
    console.error('AI candidate evaluation error:', error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'AI 전략 평가 중 서버 오류가 발생했습니다.',
      },
      500,
    );
  }
}
