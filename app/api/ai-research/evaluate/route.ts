
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  validateStrategySpec,
  type StrategySpec,
} from '../../../../lib/strategy-spec';
import {
  runStrategyBacktest,
  type StrategyBacktestConfig,
} from '../../../../lib/strategy-backtest-engine';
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

const BACKTEST_CONFIG: Partial<StrategyBacktestConfig> = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0.02,
};

type CandidateRow = {
  id: string | number;
  cycle_id: string | number;
  strategy_name: string;
  strategy_version: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
  status: string;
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
    /^\d+$/.test(value) &&
    BigInt(value) > 0n
  ) {
    return value;
  }

  return null;
}

function reconstructStrategy(
  candidate: CandidateRow,
): unknown {
  const parameters = candidate.parameters;

  return {
    specVersion: parameters.specVersion,
    name: candidate.strategy_name,
    description: parameters.description,
    instrument: 'BTC-USDT',
    timeframe: parameters.timeframe,
    direction: parameters.direction,
    strategyType: candidate.strategy_type,
    hypothesis: candidate.hypothesis,
    entry: candidate.entry_rules,
    exit: candidate.exit_rules,
    risk: parameters.risk,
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
): {
  passed: boolean;
  rejectionReason: string | null;
  metrics: Record<string, unknown>;
} {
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
  startTime: number | null,
  endTime: number | null,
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
      AND (${startTime}::bigint IS NULL OR c.candle_time >= ${startTime})
      AND (${endTime}::bigint IS NULL OR c.candle_time < ${endTime})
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
        AND (${startTime}::bigint IS NULL OR c.candle_time >= ${startTime})
        AND (${endTime}::bigint IS NULL OR c.candle_time < ${endTime})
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
      SELECT id, instrument, timeframe, status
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

    const candidates = await sql`
      SELECT
        id,
        cycle_id,
        strategy_name,
        strategy_version,
        strategy_type,
        hypothesis,
        parameters,
        entry_rules,
        exit_rules,
        status
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND status = 'GENERATED'
      ORDER BY id ASC
      LIMIT ${MAX_CANDIDATES}
    ` as CandidateRow[];

    if (candidates.length === 0) {
      return jsonResponse(
        { success: false, error: '평가할 전략 후보가 없습니다.' },
        422,
      );
    }

    const timeframe = String(cycle.timeframe);
    const dataset = await loadCandles(
      sql,
      'BTC-USDT',
      timeframe,
      null,
      null,
    );

    const totalCandles = dataset.candles.length;

    // 시간 순서대로 Train / Validation / Test 분리.
    // Test 데이터는 초기 평가와 선별에 사용하지 않는다.
    const trainEnd = Math.floor(totalCandles * 0.60);
    const validationEnd = Math.floor(totalCandles * 0.80);

    const trainCandles = dataset.candles.slice(0, trainEnd);
    const validationCandles = dataset.candles.slice(
      trainEnd,
      validationEnd,
    );

    const testCandles = dataset.candles.slice(validationEnd);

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

    const evaluationSummaries: EvaluationSummary[] = [];

    for (const candidate of candidates) {
      const candidateId = String(candidate.id);

      const reconstructed = reconstructStrategy(candidate);
      const validation = validateStrategySpec(reconstructed);

      if (!validation.valid || !validation.strategy) {
        const reason = validation.errors.join(' ');

        await sql`
          UPDATE ai_strategy_candidates
          SET
            status = 'REJECTED',
            rejection_reason = ${reason},
            updated_at = NOW()
          WHERE id = ${candidateId}
        `;

        evaluationSummaries.push({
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

      const trainResult = runStrategyBacktest(
        strategy,
        trainCandles,
        BACKTEST_CONFIG,
      );

      if (!trainResult.success) {
        const reason = trainResult.errors.join(' ');

        await sql`
          UPDATE ai_strategy_candidates
          SET
            status = 'REJECTED',
            rejection_reason = ${reason},
            updated_at = NOW()
          WHERE id = ${candidateId}
        `;

        evaluationSummaries.push({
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

      const trainEvaluation = evaluateMetrics(
        trainResult as unknown as Record<string, unknown>,
      );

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
          'TRAINING',
          'TRAIN',
          ${trainCandles[0].candleTime},
          ${trainCandles[trainCandles.length - 1].candleTime},
          ${trainEvaluation.metrics.totalReturnPct},
          ${trainEvaluation.metrics.maxDrawdownPct},
          ${trainEvaluation.metrics.winRate},
          ${trainEvaluation.metrics.profitFactor},
          ${trainEvaluation.metrics.totalTrades},
          ${trainEvaluation.metrics.totalFees},
          ${trainEvaluation.metrics.slippageCost},
          ${trainEvaluation.passed},
          ${trainEvaluation.rejectionReason},
          ${JSON.stringify(trainEvaluation.metrics)}::jsonb,
          ${JSON.stringify(BACKTEST_CONFIG)}::jsonb,
          NOW()
        )
      `;

      if (!trainEvaluation.passed) {
        const reason = trainEvaluation.rejectionReason ?? '학습 단계 탈락';

        await sql`
          UPDATE ai_strategy_candidates
          SET
            status = 'REJECTED',
            rejection_reason = ${reason},
            updated_at = NOW()
          WHERE id = ${candidateId}
        `;

        evaluationSummaries.push({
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

      const validationResult = runStrategyBacktest(
        strategy,
        validationCandles,
        BACKTEST_CONFIG,
      );

      if (!validationResult.success) {
        const reason = validationResult.errors.join(' ');

        await sql`
          UPDATE ai_strategy_candidates
          SET
            status = 'REJECTED',
            rejection_reason = ${reason},
            updated_at = NOW()
          WHERE id = ${candidateId}
        `;

        evaluationSummaries.push({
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

      const validationEvaluation = evaluateMetrics(
        validationResult as unknown as Record<string, unknown>,
      );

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
          'VALIDATION',
          'VALIDATION',
          ${validationCandles[0].candleTime},
          ${validationCandles[validationCandles.length - 1].candleTime},
          ${validationEvaluation.metrics.totalReturnPct},
          ${validationEvaluation.metrics.maxDrawdownPct},
          ${validationEvaluation.metrics.winRate},
          ${validationEvaluation.metrics.profitFactor},
          ${validationEvaluation.metrics.totalTrades},
          ${validationEvaluation.metrics.totalFees},
          ${validationEvaluation.metrics.slippageCost},
          ${validationEvaluation.passed},
          ${validationEvaluation.rejectionReason},
          ${JSON.stringify(validationEvaluation.metrics)}::jsonb,
          ${JSON.stringify(BACKTEST_CONFIG)}::jsonb,
          NOW()
        )
      `;

      if (!validationEvaluation.passed) {
        const reason =
          validationEvaluation.rejectionReason ?? '검증 단계 탈락';

        await sql`
          UPDATE ai_strategy_candidates
          SET
            status = 'REJECTED',
            rejection_reason = ${reason},
            updated_at = NOW()
          WHERE id = ${candidateId}
        `;

        evaluationSummaries.push({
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
          status = 'PASSED',
          rejection_reason = NULL,
          updated_at = NOW()
        WHERE id = ${candidateId}
      `;

      evaluationSummaries.push({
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

    const completedCount = evaluationSummaries.length;
    const passedCount = evaluationSummaries.filter(
      (item) => item.passed,
    ).length;

    await sql`
      UPDATE ai_research_cycles
      SET completed_candidates = ${completedCount}
      WHERE id = ${cycleId}
    `;

    return jsonResponse({
      success: true,
      message: 'AI 전략 후보의 학습 및 검증 백테스트가 완료되었습니다.',
      cycleId,
      dataInfo: {
        instrument: 'BTC-USDT',
        timeframe,
        totalCandles,
        trainCandles: trainCandles.length,
        validationCandles: validationCandles.length,
        testCandles: testCandles.length,
        testUsage: '최종 미사용 테스트 구간으로 보류',
      },
      config: {
        initialCapital: 10000,
        feeRatePct: 0.05,
        slippagePct: 0.02,
        minimumTrades: 30,
        maximumDrawdownPct: 25,
        minimumProfitFactor: 1.2,
      },
      summary: {
        evaluated: completedCount,
        passed: passedCount,
        rejected: completedCount - passedCount,
      },
      results: evaluationSummaries,
      warnings: [
        '최종 테스트 구간은 이번 평가 및 전략 선별에 사용하지 않았습니다.',
        '현재 백테스트 엔진에는 펀딩비, 강제청산, 거래소 최소 주문 수량 및 상세 유동성 모델이 반영되지 않았습니다.',
        'Train 및 Validation 통과는 미래 수익을 보장하지 않습니다.',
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
