
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  validateStrategySpec,
  type StrategySpec,
} from '../../../../lib/strategy-spec';
import { runStrategyBacktest } from '../../../../lib/strategy-backtest-engine';
import {
  parseStrategyCandleRow,
  type StrategyCandleSnapshot,
} from '../../../../lib/strategy-market-data';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const BATCH_SIZE = 5000;
const MAX_CANDLES = 100000;
const MAX_CANDIDATES = 10;

const BACKTEST_CONFIG = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0.02,
};

type CandidateRow = {
  id: string | number;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
};

type EvaluationSummary = {
  candidateId: string;
  strategyName: string;
  strategyType: string;
  success: boolean;
  passed: boolean;
  rejectionReason: string | null;
  datasetRole: string;
  metrics?: Record<string, unknown>;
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
): unknown {
  return {
    specVersion: candidate.parameters.specVersion,
    name: candidate.strategy_name,
    description: candidate.parameters.description,
    instrument: 'BTC-USDT',
    timeframe: candidate.parameters.timeframe,
    direction: candidate.parameters.direction,
    strategyType: candidate.strategy_type,
    hypothesis: candidate.hypothesis,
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

function evaluateMetrics(
  result: Record<string, unknown>,
) {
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

  const metrics = {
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

  if (totalTrades === null || totalTrades < 30) {
    failures.push('거래 표본이 30회 미만입니다.');
  }

  if (
    maxDrawdownPct !== null &&
    Math.abs(maxDrawdownPct) > 25
  ) {
    failures.push('최대 낙폭이 25%를 초과했습니다.');
  }

  if (
    profitFactor !== null &&
    profitFactor < 1.2
  ) {
    failures.push('Profit Factor가 1.2 미만입니다.');
  }

  if (
    totalReturnPct !== null &&
    totalReturnPct <= 0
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

async function loadCandles(
  sql: ReturnType<typeof getDatabase>,
  instrument: string,
  timeframe: string,
): Promise<{
  candles: StrategyCandleSnapshot[];
  totalRecords: number;
}> {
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
        i.return_24
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time
      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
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

export async function POST(request: NextRequest) {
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
      SELECT id, instrument, timeframe, status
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

    // 이미 TEST 평가가 시작된 사이클은 재실행하지 않는다.
    const existingTests = await sql`
      SELECT COUNT(*) AS total
      FROM ai_strategy_evaluations e
      INNER JOIN ai_strategy_candidates c
        ON c.id = e.candidate_id
      WHERE c.cycle_id = ${cycleId}
        AND e.dataset_role = 'TEST'
    `;

    if (Number(existingTests[0]?.total ?? 0) > 0) {
      return jsonResponse(
        {
          success: false,
          error:
            '이 연구 사이클은 이미 최종 TEST 평가가 기록되어 있습니다. TEST 데이터 재사용을 방지하기 위해 재실행할 수 없습니다.',
        },
        409,
      );
    }

    // 학습 및 검증을 모두 통과한 후보만 선택한다.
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
        AND c.status = 'PASSED'
        AND EXISTS (
          SELECT 1
          FROM ai_strategy_evaluations e
          WHERE e.candidate_id = c.id
            AND e.dataset_role = 'VALIDATION'
            AND e.passed = TRUE
        )
      ORDER BY c.id ASC
      LIMIT ${MAX_CANDIDATES}
    ` as CandidateRow[];

    if (candidates.length === 0) {
      return jsonResponse(
        {
          success: false,
          error:
            '최종 TEST를 실행할 후보가 없습니다. 먼저 학습 및 검증 평가를 완료하고 통과한 전략이 있어야 합니다.',
        },
        422,
      );
    }

    const timeframe = String(cycle.timeframe);

    const dataset = await loadCandles(
      sql,
      'BTC-USDT',
      timeframe,
    );

    const totalCandles = dataset.candles.length;

    // 기존 평가 API와 동일한 시간순 60/20/20 분할
    const trainEnd = Math.floor(totalCandles * 0.6);
    const validationEnd = Math.floor(totalCandles * 0.8);

    const testCandles = dataset.candles.slice(validationEnd);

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

    // 먼저 모든 후보의 TEST 계산을 완료한다.
    const pendingEvaluations: Array<{
      candidateId: string;
      metrics: ReturnType<typeof evaluateMetrics>['metrics'];
      passed: boolean;
      rejectionReason: string | null;
    }> = [];

    for (const candidate of candidates) {
      const candidateId = String(candidate.id);

      const validation = validateStrategySpec(
        reconstructStrategy(candidate),
      );

      if (!validation.valid || !validation.strategy) {
        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: false,
          passed: false,
          rejectionReason: validation.errors.join(' '),
          datasetRole: 'TEST',
          errors: validation.errors,
        });

        continue;
      }

      const strategy: StrategySpec = validation.strategy;

      const testResult = runStrategyBacktest(
        strategy,
        testCandles,
        BACKTEST_CONFIG,
      );

      if (!testResult.success) {
        summaries.push({
          candidateId,
          strategyName: candidate.strategy_name,
          strategyType: candidate.strategy_type,
          success: false,
          passed: false,
          rejectionReason: testResult.errors.join(' '),
          datasetRole: 'TEST',
          errors: testResult.errors,
        });

        continue;
      }

      const evaluation = evaluateMetrics(
        testResult as unknown as Record<string, unknown>,
      );

      pendingEvaluations.push({
        candidateId,
        metrics: evaluation.metrics,
        passed: evaluation.passed,
        rejectionReason: evaluation.rejectionReason,
      });

      summaries.push({
        candidateId,
        strategyName: candidate.strategy_name,
        strategyType: candidate.strategy_type,
        success: true,
        passed: evaluation.passed,
        rejectionReason: evaluation.rejectionReason,
        datasetRole: 'TEST',
        metrics: evaluation.metrics,
      });
    }

    // 계산 결과를 TEST 전용 평가 기록으로 저장한다.
    for (const evaluation of pendingEvaluations) {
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
          ${evaluation.candidateId},
          'FINAL_TEST',
          'TEST',
          ${testCandles[0].candleTime},
          ${testCandles[testCandles.length - 1].candleTime},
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
          ${JSON.stringify({
            ...BACKTEST_CONFIG,
            purpose: 'FINAL_HOLDOUT_TEST',
            minimumTrades: 30,
            maximumDrawdownPct: 25,
            minimumProfitFactor: 1.2,
          })}::jsonb,
          NOW()
        )
      `;
    }

    const passedCount = summaries.filter(
      (item) => item.success && item.passed,
    ).length;

    const failedCount = summaries.filter(
      (item) => !item.success || !item.passed,
    ).length;

    return jsonResponse({
      success: true,
      message: '최종 독립 TEST 평가가 완료되었습니다.',
      cycleId,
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
        ...BACKTEST_CONFIG,
        minimumTrades: 30,
        maximumDrawdownPct: 25,
        minimumProfitFactor: 1.2,
      },
      summary: {
        evaluated: summaries.length,
        passed: passedCount,
        rejected: failedCount,
        saved: pendingEvaluations.length,
      },
      results: summaries,
      warnings: [
        'TEST 결과는 전략 선택이나 조건 수정에 사용하지 않고 최종 성능 확인용으로만 사용해야 합니다.',
        'TEST 결과를 확인한 뒤 전략을 수정하면 해당 TEST 데이터는 더 이상 독립 평가 데이터가 아닙니다.',
        '현재 엔진에는 펀딩비, 강제청산, 최소 주문 수량 및 상세 유동성 모델이 반영되지 않았습니다.',
        '최대 낙폭은 실제 틱 단위 손실이 아닌 엔진의 캔들 기반 계산값입니다.',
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
