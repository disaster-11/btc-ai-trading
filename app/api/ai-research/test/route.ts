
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
const MAX_CANDIDATES_PER_REQUEST = 10;

type CandidateRow = {
  id: string | number;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
};

type Metrics = {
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

type Evaluation = {
  passed: boolean;
  rejectionReason: string | null;
  metrics: Metrics;
};

type EvaluationSummary = {
  candidateId: string;
  strategyName: string;
  strategyType: string;
  success: boolean;
  passed: boolean;
  rejectionReason: string | null;
  datasetRole: string;
  metrics?: Metrics;
  errors?: string[];
  reusedExistingResult?: boolean;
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
    timeframe: candidate.parameters.timeframe ?? cycleTimeframe,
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
): Evaluation {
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
    'totalSlippageCost',
    'slippageCost',
    'slippage_cost',
  ]);

  const metrics: Metrics = {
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
  outcome: Evaluation,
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

async function loadExistingTest(
  sql: ReturnType<typeof getDatabase>,
  candidateId: string,
): Promise<Evaluation | null> {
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
      AND dataset_role = 'TEST'
      AND evaluation_stage = 'OUT_OF_SAMPLE'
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

async function saveTestEvaluation(
  sql: ReturnType<typeof getDatabase>,
  candidateId: string,
  candles: StrategyCandleSnapshot[],
  strategy: StrategySpec,
  evaluation: Evaluation,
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
      'OUT_OF_SAMPLE',
      'TEST',
      ${candles[0].candleTime},
      ${candles[candles.length - 1].candleTime},
      ${evaluation.metrics.totalReturnPct},
      ${evaluation.metrics.maxDrawdownPct},
      ${evaluation.metrics.winRate},
      ${evaluation.metrics.profitFactor},
      ${evaluation.metrics.totalTrades},
      ${evaluation.metrics.totalFees},
      ${evaluation.metrics.slippageCost},
      ${evaluation.passed},
      ${evaluation.rejectionReason},
      ${JSON.stringify(evaluation.metrics)}::jsonb,
      ${JSON.stringify(createStrategyEvaluationConfig({
        targetRegime: strategy.targetRegime ?? null,
        regimeFilterApplied: Boolean(strategy.targetRegime),
        purpose: 'FINAL_HOLDOUT_TEST',
        minimumTrades: STRATEGY_EVALUATION_THRESHOLDS.minimumTrades,
        maximumDrawdownPct: STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct,
        minimumProfitFactor: STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor,
      }))}::jsonb,
      NOW()
    )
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
        {
          success: false,
          error: '요청 JSON이 올바르지 않습니다.',
        },
        400,
      );
    }

    if (
      !isRecord(body) ||
      Object.keys(body).some((key) => key !== 'cycleId')
    ) {
      return jsonResponse(
        {
          success: false,
          error: '요청 데이터 구조가 올바르지 않습니다.',
        },
        400,
      );
    }

    const cycleId = parsePositiveId(body.cycleId);

    if (!cycleId) {
      return jsonResponse(
        {
          success: false,
          error: '올바른 cycleId가 필요합니다.',
        },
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
        {
          success: false,
          error: '연구 사이클을 찾을 수 없습니다.',
        },
        404,
      );
    }

    const cycle = cycles[0];
    const researchConfig = isRecord(cycle.research_config) ? cycle.research_config : {};
    const researchProtocol = isRecord(researchConfig.researchProtocol)
      ? researchConfig.researchProtocol
      : null;
    if (researchProtocol) {
      return jsonResponse({
        success: false,
        error: '새 연구 프로토콜에서는 과거 20% 홀드아웃을 독립 TEST로 실행하지 않습니다. 미래 데이터 lockbox를 별도 구성하고 동결하는 전용 승인 절차가 구현될 때까지 TEST 실행은 차단됩니다.',
        testPolicy: researchProtocol.independentTest ?? null,
        independentTestExecuted: false,
      }, 409);
    }
    const dataSnapshot = isRecord(researchConfig.dataSnapshot) ? researchConfig.dataSnapshot : {};
    const snapshotLatestCandleTime = Number(dataSnapshot.latestCandleTime);
    const architectureVersion = Number(researchConfig.researchArchitectureVersion ?? 1);
    if (architectureVersion < 8 || researchConfig.regimeClassifierVersion !== REGIME_CLASSIFIER_VERSION) {
      return jsonResponse({ success: false, error: '이전 연구 아키텍처 또는 레짐 분류기 버전의 사이클은 현재 독립 TEST 파이프라인에서 사용할 수 없습니다. 새 데이터 스냅샷으로 연구 사이클을 생성하세요.' }, 409);
    }
    if (!Number.isSafeInteger(snapshotLatestCandleTime) || snapshotLatestCandleTime <= 0) {
      return jsonResponse({ success: false, error: '연구 데이터 스냅샷이 없어 평가를 시작할 수 없습니다.' }, 422);
    }
    const snapshotCheck = await verifyResearchDatasetSnapshot(sql, String(cycle.instrument), String(cycle.timeframe), dataSnapshot);
    if (!snapshotCheck.valid) {
      return jsonResponse({ success: false, error: snapshotCheck.reason ?? '연구 데이터 스냅샷 검증에 실패했습니다.' }, 409);
    }
    const requiresWalkForward = true;

    if (
      cycle.instrument !== 'BTC-USDT' ||
      !['1H', '4H', '1D'].includes(String(cycle.timeframe))
    ) {
      return jsonResponse(
        {
          success: false,
          error: '지원하지 않는 연구 대상입니다.',
        },
        400,
      );
    }

    // 5세대 연구가 완료된 뒤에도 최종 TEST를 실행할 수 있다.
    if (
      !['RUNNING', 'CREATED', 'COMPLETED'].includes(
        String(cycle.status),
      )
    ) {
      return jsonResponse(
        {
          success: false,
          error: `현재 사이클 상태에서는 TEST를 실행할 수 없습니다: ${cycle.status}`,
        },
        409,
      );
    }

    // TRAIN과 VALIDATION을 모두 통과한 후보만 선택한다.
    const candidates = await sql`
      SELECT
        c.id,
        c.strategy_name,
        c.strategy_type,
        c.hypothesis,
        c.parameters,
        c.entry_rules,
        c.exit_rules
      FROM ai_strategy_candidates c
      WHERE c.cycle_id = ${cycleId}
        AND c.status = 'TESTING'
        AND EXISTS (
          SELECT 1
          FROM ai_strategy_evaluations e
          WHERE e.candidate_id = c.id
            AND e.dataset_role = 'VALIDATION'
            AND e.evaluation_stage = 'VALIDATION'
            AND e.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
            AND e.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
            AND e.passed = TRUE
        )
        AND (
          ${!requiresWalkForward}
          OR EXISTS (
            SELECT 1
            FROM ai_strategy_evaluations w
            WHERE w.candidate_id = c.id
              AND w.dataset_role = 'VALIDATION'
              AND w.evaluation_stage = 'WALK_FORWARD'
              AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
              AND w.passed = TRUE
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ai_strategy_evaluations t
          WHERE t.candidate_id = c.id
            AND t.dataset_role = 'TEST'
            AND t.evaluation_stage = 'OUT_OF_SAMPLE'
            AND t.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
            AND t.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
        )
      ORDER BY c.id ASC
      LIMIT ${MAX_CANDIDATES_PER_REQUEST}
    ` as CandidateRow[];

    if (candidates.length === 0) {
      await sql`
        UPDATE ai_strategy_candidates c
        SET status = CASE WHEN t.passed THEN 'PASSED' ELSE 'REJECTED' END,
            rejection_reason = t.rejection_reason,
            updated_at = NOW()
        FROM ai_strategy_evaluations t
        WHERE c.cycle_id = ${cycleId} AND c.status = 'TESTING'
          AND t.candidate_id = c.id
          AND t.dataset_role = 'TEST' AND t.evaluation_stage = 'OUT_OF_SAMPLE'
          AND t.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
          AND t.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
      `;
      const eligibleRows = await sql`
        SELECT COUNT(*)::int AS total
        FROM ai_strategy_candidates c
        WHERE c.cycle_id = ${cycleId}
          AND c.status = 'TESTING'
          AND EXISTS (
            SELECT 1 FROM ai_strategy_evaluations e
            WHERE e.candidate_id = c.id
              AND e.dataset_role = 'VALIDATION'
              AND e.evaluation_stage = 'VALIDATION'
              AND e.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND e.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
              AND e.passed = TRUE
          )
          AND (
            ${!requiresWalkForward}
            OR EXISTS (
              SELECT 1 FROM ai_strategy_evaluations w
              WHERE w.candidate_id = c.id
                AND w.dataset_role = 'VALIDATION'
                AND w.evaluation_stage = 'WALK_FORWARD'
                AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
                AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
                AND w.passed = TRUE
            )
          )
      `;
      const eligibleTotal = Number(eligibleRows[0]?.total ?? 0);
      const existingTestRows = await sql`
        SELECT
          COUNT(DISTINCT c.id) FILTER (
            WHERE t.id IS NOT NULL OR c.status IN ('PASSED', 'REJECTED')
          )::int AS evaluated,
          COUNT(DISTINCT c.id) FILTER (WHERE t.passed = TRUE)::int AS passed,
          COUNT(DISTINCT c.id) FILTER (
            WHERE t.passed = FALSE OR (t.id IS NULL AND c.status = 'REJECTED')
          )::int AS rejected
        FROM ai_strategy_candidates c
        LEFT JOIN ai_strategy_evaluations t
          ON t.candidate_id = c.id
          AND t.dataset_role = 'TEST'
          AND t.evaluation_stage = 'OUT_OF_SAMPLE'
          AND t.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
          AND t.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
        WHERE c.cycle_id = ${cycleId}
          AND EXISTS (
            SELECT 1 FROM ai_strategy_evaluations e
            WHERE e.candidate_id = c.id
              AND e.dataset_role = 'VALIDATION'
              AND e.evaluation_stage = 'VALIDATION'
              AND e.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND e.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
              AND e.passed = TRUE
          )
          AND EXISTS (
            SELECT 1 FROM ai_strategy_evaluations w
            WHERE w.candidate_id = c.id
              AND w.dataset_role = 'VALIDATION'
              AND w.evaluation_stage = 'WALK_FORWARD'
              AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
              AND w.passed = TRUE
          )
      `;
      const existingSummary = existingTestRows[0] ?? {};
      const existingEvaluated = Number(existingSummary.evaluated ?? 0);
      if (eligibleTotal === 0 && existingEvaluated === 0) {
        return jsonResponse({ success: false, error: '독립 TEST 대상이 없습니다. TRAIN, VALIDATION 및 WALK-FORWARD 통과 후보와 현재 버전의 데이터 스냅샷을 확인하세요.' }, 422);
      }
      return jsonResponse({
        success: true,
        message: '모든 적격 후보의 독립 TEST 평가가 이미 완료되었습니다.',
        cycleId,
        hasMore: false,
        reusedExistingResults: true,
        summary: {
          evaluated: existingEvaluated,
          passed: Number(existingSummary.passed ?? 0),
          rejected: Number(existingSummary.rejected ?? 0),
          newlySaved: 0,
          reusedExisting: existingEvaluated,
        },
      });
    }

    const timeframe = String(cycle.timeframe);

    const dataset = await loadCandles(
      sql,
      'BTC-USDT',
      timeframe,
      snapshotLatestCandleTime,
    );

    const totalCandles = dataset.candles.length;

    // TRAINING API와 동일한 시간순 55/25/20 분할
    const split = getChronologicalSplitBoundaries(totalCandles);
    const trainEnd = split.trainEnd;
    const validationEnd = split.validationEnd;

    const testCandles = dataset.candles.slice(
      split.historicalHoldoutStart,
      split.historicalHoldoutEnd,
    );

    if (testCandles.length < 50) {
      return jsonResponse(
        {
          success: false,
          error: '최종 TEST 데이터가 충분하지 않습니다.',
          dataInfo: {
            totalCandles,
            testCandles: testCandles.length,
          },
        },
        422,
      );
    }

    const summaries: EvaluationSummary[] = [];

    for (const candidate of candidates) {
      const candidateId = String(candidate.id);

      // 기존 TEST 결과가 있으면 다시 계산하지 않는다.
      const existing = await loadExistingTest(
        sql,
        candidateId,
      );

      if (existing) {
        await sql`UPDATE ai_strategy_candidates SET status = ${existing.passed ? 'PASSED' : 'REJECTED'}, rejection_reason = ${existing.rejectionReason}, updated_at = NOW() WHERE id = ${candidateId} AND status = 'TESTING'`;
        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: true,
          passed: existing.passed,
          rejectionReason: existing.rejectionReason,
          datasetRole: 'TEST',
          metrics: existing.metrics,
          reusedExistingResult: true,
        });

        continue;
      }

      const validation = validateStrategySpec(
        reconstructStrategy(candidate, timeframe),
      );

      if (!validation.valid || !validation.strategy) {
        const reason = validation.errors.join(' ');
        await sql`UPDATE ai_strategy_candidates SET status = 'REJECTED', rejection_reason = ${reason}, updated_at = NOW() WHERE id = ${candidateId} AND status = 'TESTING'`;
        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: false,
          passed: false,
          rejectionReason: reason,
          datasetRole: 'TEST',
          errors: validation.errors,
        });

        continue;
      }

      const strategy: StrategySpec = validation.strategy;

      const testResult = runStrategyBacktest(
        strategy,
        testCandles,
        STRATEGY_BACKTEST_CONFIG,
      );

      if (!testResult.success) {
        const reason = testResult.errors.join(' ');
        await sql`UPDATE ai_strategy_candidates SET status = 'REJECTED', rejection_reason = ${reason}, updated_at = NOW() WHERE id = ${candidateId} AND status = 'TESTING'`;
        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: false,
          passed: false,
          rejectionReason: reason,
          datasetRole: 'TEST',
          errors: testResult.errors,
        });

        continue;
      }

      const evaluation = evaluateMetrics(
        testResult as unknown as Record<string, unknown>,
      );
      attachAllMarketMetrics(evaluation, strategy, testCandles);

      await saveTestEvaluation(
        sql,
        candidateId,
        testCandles,
        strategy,
        evaluation,
      );
      await sql`UPDATE ai_strategy_candidates SET status = ${evaluation.passed ? 'PASSED' : 'REJECTED'}, rejection_reason = ${evaluation.rejectionReason}, updated_at = NOW() WHERE id = ${candidateId} AND status = 'TESTING'`;

      summaries.push({
        candidateId,
        strategyName: candidate.strategy_name,
        strategyType: candidate.strategy_type,
        success: true,
        passed: evaluation.passed,
        rejectionReason: evaluation.rejectionReason,
        datasetRole: 'TEST',
        metrics: evaluation.metrics,
        reusedExistingResult: false,
      });
    }

    const passedCount = summaries.filter(
      (item) => item.success && item.passed,
    ).length;

    const failedCount = summaries.filter(
      (item) => !item.success || !item.passed,
    ).length;

    const savedCount = summaries.filter(
      (item) =>
        item.success &&
        item.reusedExistingResult === false,
    ).length;

    const remainingRows = await sql`
      SELECT COUNT(*)::int AS count
      FROM ai_strategy_candidates c
      WHERE c.cycle_id = ${cycleId}
        AND c.status = 'TESTING'
        AND EXISTS (
          SELECT 1 FROM ai_strategy_evaluations e
          WHERE e.candidate_id = c.id
            AND e.dataset_role = 'VALIDATION'
            AND e.evaluation_stage = 'VALIDATION'
            AND e.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
            AND e.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
            AND e.passed = TRUE
        )
        AND (
          ${!requiresWalkForward}
          OR EXISTS (
            SELECT 1 FROM ai_strategy_evaluations w
            WHERE w.candidate_id = c.id
              AND w.dataset_role = 'VALIDATION'
              AND w.evaluation_stage = 'WALK_FORWARD'
              AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
              AND w.passed = TRUE
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM ai_strategy_evaluations t
          WHERE t.candidate_id = c.id
            AND t.dataset_role = 'TEST'
            AND t.evaluation_stage = 'OUT_OF_SAMPLE'
              AND t.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND t.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
        )
    `;
    const hasMore = Number(remainingRows[0]?.count ?? 0) > 0;

    const reusedCount = summaries.filter(
      (item) => item.reusedExistingResult === true,
    ).length;

    return jsonResponse({
      success: true,
      message: hasMore ? '최종 독립 TEST 일부 묶음 평가가 완료되었습니다.' : '최종 독립 TEST 평가가 모두 완료되었습니다.',
      cycleId,
      hasMore,
      dataInfo: {
        instrument: 'BTC-USDT',
        timeframe,
        totalCandles,
        trainCandles: trainEnd,
        validationCandles: validationEnd - trainEnd,
        testCandles: testCandles.length,
        testStart: testCandles[0].candleTime,
        testEnd: testCandles[testCandles.length - 1].candleTime,
        testUsage: '마지막 20% 독립 평가',
      },
      config: {
        ...STRATEGY_BACKTEST_CONFIG,
        minimumTrades: STRATEGY_EVALUATION_THRESHOLDS.minimumTrades,
        maximumDrawdownPct: STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct,
        minimumProfitFactor: STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor,
      },
      summary: {
        evaluated: summaries.length,
        passed: passedCount,
        rejected: failedCount,
        newlySaved: savedCount,
        reusedExisting: reusedCount,
      },
      results: summaries,
      warnings: [
        'TEST 결과는 전략 생성이나 조건 개선에 전달하지 않습니다.',
        '현재 평가 설정 버전과 데이터 지문이 일치하는 TEST 결과만 재사용합니다.',
        '중간 오류가 발생하면 아직 TEST 결과가 없는 후보부터 이어서 처리할 수 있습니다.',
        'TEST 결과를 확인한 뒤 전략을 수정하면 해당 TEST 데이터는 더 이상 독립 평가 데이터가 아닙니다.',
        '현재 엔진에는 펀딩비, 강제청산, 최소 주문 수량 및 상세 유동성 모델이 반영되지 않았습니다.',
        '백테스트 결과는 미래 수익을 보장하지 않으며 실거래를 실행하지 않습니다.',
      ],
    });
  } catch (error) {
    console.error('AI final TEST evaluation error:', error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : '최종 TEST 평가 중 서버 오류가 발생했습니다.',
      },
      500,
    );
  }
}
