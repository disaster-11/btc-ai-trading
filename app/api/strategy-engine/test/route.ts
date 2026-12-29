
import { NextResponse } from 'next/server';

import {
  runStrategyBacktest,
} from '../../../../lib/strategy-backtest-engine';

import type {
  StrategySpec,
} from '../../../../lib/strategy-spec';

import type {
  StrategyCandleSnapshot,
} from '../../../../lib/strategy-market-data';

export const dynamic = 'force-dynamic';

interface TestResult {
  name: string;
  passed: boolean;
  details: string;
}

function createStrategy(
  direction: 'LONG_ONLY' | 'SHORT_ONLY',
): StrategySpec {
  return {
    specVersion: 1,
    name: `자동 테스트 ${direction}`,
    description: '백테스트 엔진 자동 검증',
    instrument: 'BTC-USDT',
    timeframe: '1H',
    direction,
    strategyType: 'PRICE_ACTION',
    hypothesis: '테스트용 진입 조건 검증',
    targetRegime: {
      trend: 'SIDEWAYS',
      volatility: 'NORMAL',
    },
    entry: {
      long: direction === 'LONG_ONLY'
        ? {
            logic: 'ALL',
            conditions: [
              {
                left: { type: 'FIELD', value: 'close' },
                operator: 'GT',
                right: { type: 'NUMBER', value: 100 },
              },
            ],
          }
        : undefined,
      short: direction === 'SHORT_ONLY'
        ? {
            logic: 'ALL',
            conditions: [
              {
                left: { type: 'FIELD', value: 'close' },
                operator: 'LT',
                right: { type: 'NUMBER', value: 100 },
              },
            ],
          }
        : undefined,
    },
    exit: {
      stopLossPct: 0.05,
      takeProfitPct: 0.05,
      exitOnOppositeSignal: false,
      maxHoldingBars: 100,
    },
    risk: {
      positionSizePct: 100,
    },
  };
}

function createCandles(
  signal: 'LONG' | 'SHORT',
  outcome: 'TAKE_PROFIT' | 'STOP_LOSS',
  regimes?: Array<{
    trend: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
    volatility: 'HIGH' | 'NORMAL';
  } | null>,
): StrategyCandleSnapshot[] {
  const signalClose = signal === 'LONG' ? 101 : 99;

  const exitCandle =
    signal === 'LONG'
      ? outcome === 'TAKE_PROFIT'
        ? {
            open: 100,
            high: 106,
            low: 99,
            close: 100,
          }
        : {
            open: 100,
            high: 101,
            low: 94,
            close: 96,
          }
      : outcome === 'TAKE_PROFIT'
        ? {
            open: 100,
            high: 101,
            low: 94,
            close: 100,
          }
        : {
            open: 100,
            high: 106,
            low: 99,
            close: 104,
          };

  const rawCandles = [
    {
      open: 99,
      high: 100,
      low: 98,
      close: 99,
    },
    {
      open: 100,
      high: 102,
      low: 98,
      close: signalClose,
    },
    exitCandle,
    {
      open: 100,
      high: 101,
      low: 99,
      close: 100,
    },
  ];

  return rawCandles.map((candle, index) => ({
    candleTime: 1_700_000_000_000 + index * 3_600_000,
    regime: regimes?.[index] === undefined
      ? {
          trend: 'SIDEWAYS' as const,
          volatility: 'NORMAL' as const,
        }
      : regimes[index],
    marketData: {
      ...candle,
      volume: 1000,
      ema_20: null,
      ema_50: null,
      ema_200: null,
      rsi_14: null,
      macd: null,
      macd_signal: null,
      macd_histogram: null,
      atr_14: null,
      volume_sma_20: null,
      return_1: null,
      return_3: null,
      return_6: null,
      return_24: null,
    },
  }));
}

function addTest(
  results: TestResult[],
  name: string,
  condition: boolean,
  details: string,
): void {
  results.push({
    name,
    passed: condition,
    details,
  });
}

export async function GET() {
  const results: TestResult[] = [];

  const scenarios = [
    {
      name: '롱 익절',
      direction: 'LONG' as const,
      outcome: 'TAKE_PROFIT' as const,
    },
    {
      name: '롱 손절',
      direction: 'LONG' as const,
      outcome: 'STOP_LOSS' as const,
    },
    {
      name: '숏 익절',
      direction: 'SHORT' as const,
      outcome: 'TAKE_PROFIT' as const,
    },
    {
      name: '숏 손절',
      direction: 'SHORT' as const,
      outcome: 'STOP_LOSS' as const,
    },
  ];

  for (const scenario of scenarios) {
    try {
      const strategy = createStrategy(
        scenario.direction === 'LONG'
          ? 'LONG_ONLY'
          : 'SHORT_ONLY',
      );

      const candles = createCandles(
        scenario.direction,
        scenario.outcome,
      );

      const result = runStrategyBacktest(
        strategy,
        candles,
        {
          initialCapital: 10000,
          feeRatePct: 0,
          slippagePct: 0,
        },
      );

      const trade = result.trades[0];

      const expectedReason = scenario.outcome;

      const expectedPnl =
        scenario.outcome === 'TAKE_PROFIT'
          ? 500
          : -500;

      const pnlMatches =
        trade !== undefined &&
        Math.abs(trade.netPnl - expectedPnl) < 0.000001;

      const passed =
        result.success &&
        result.totalTrades === 1 &&
        trade !== undefined &&
        trade.side === scenario.direction &&
        trade.exitReason === expectedReason &&
        pnlMatches &&
        Math.abs(
          result.finalCapital - (10000 + expectedPnl),
        ) < 0.000001;

      addTest(
        results,
        scenario.name,
        passed,
        passed && trade
          ? `예상 손익 ${expectedPnl}, 실제 손익 ${trade.netPnl}`
          : JSON.stringify({
              errors: result.errors,
              totalTrades: result.totalTrades,
              actualTrade: trade ?? null,
              finalCapital: result.finalCapital,
            }),
      );
    } catch (error) {
      addTest(
        results,
        scenario.name,
        false,
        error instanceof Error ? error.message : '알 수 없는 오류',
      );
    }
  }

  // 다음 봉 시가 진입 검사
  try {
    const result = runStrategyBacktest(
      createStrategy('LONG_ONLY'),
      createCandles('LONG', 'TAKE_PROFIT'),
      {
        initialCapital: 10000,
        feeRatePct: 0,
        slippagePct: 0,
      },
    );

    const expectedEntryTime =
      1_700_000_000_000 + 2 * 3_600_000;

    const passed =
      result.success &&
      result.trades[0]?.entryTime === expectedEntryTime &&
      result.trades[0]?.entryPrice === 100;

    addTest(
      results,
      '다음 봉 시가 진입',
      passed,
      passed
        ? '신호 다음 봉의 시가 100에 진입했습니다.'
        : JSON.stringify({
            errors: result.errors,
            trade: result.trades[0] ?? null,
          }),
    );
  } catch (error) {
    addTest(
      results,
      '다음 봉 시가 진입',
      false,
      error instanceof Error ? error.message : '알 수 없는 오류',
    );
  }

  // 수수료와 슬리피지 반영 검사
  try {
    const result = runStrategyBacktest(
      createStrategy('LONG_ONLY'),
      createCandles('LONG', 'TAKE_PROFIT'),
      {
        initialCapital: 10000,
        feeRatePct: 0.05,
        slippagePct: 0.02,
      },
    );

    const trade = result.trades[0];

    const passed =
      result.success &&
      trade !== undefined &&
      result.totalFees > 0 &&
      result.totalSlippageCost > 0 &&
      trade.netPnl < trade.grossPnl;

    addTest(
      results,
      '수수료·슬리피지 반영',
      passed,
      passed
        ? `수수료 ${result.totalFees.toFixed(4)}, 슬리피지 ${result.totalSlippageCost.toFixed(4)}`
        : JSON.stringify({
            errors: result.errors,
            totalFees: result.totalFees,
            totalSlippageCost: result.totalSlippageCost,
            trade: trade ?? null,
          }),
    );
  } catch (error) {
    addTest(
      results,
      '수수료·슬리피지 반영',
      false,
      error instanceof Error ? error.message : '알 수 없는 오류',
    );
  }

  // 목표 trend 레짐과 다른 신호에서는 신규 진입을 차단한다.
  try {
    const regimes = [
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
      { trend: 'UPTREND' as const, volatility: 'NORMAL' as const },
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
    ];
    const result = runStrategyBacktest(
      createStrategy('LONG_ONLY'),
      createCandles('LONG', 'TAKE_PROFIT', regimes),
      { initialCapital: 10000, feeRatePct: 0, slippagePct: 0 },
    );
    const passed = result.success && result.totalTrades === 0 && result.finalCapital === 10000;
    addTest(results, '목표 trend 불일치 진입 차단', passed,
      passed ? 'UPTREND 신호에서 SIDEWAYS 전략의 신규 진입이 차단되었습니다.' : JSON.stringify({ errors: result.errors, trades: result.totalTrades, finalCapital: result.finalCapital }));
  } catch (error) {
    addTest(results, '목표 trend 불일치 진입 차단', false, error instanceof Error ? error.message : '알 수 없는 오류');
  }

  // 목표 volatility 레짐과 다른 신호에서도 신규 진입을 차단한다.
  try {
    const strategy = createStrategy('LONG_ONLY');
    strategy.targetRegime = { trend: 'SIDEWAYS', volatility: 'HIGH' };
    const regimes = [
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
      { trend: 'SIDEWAYS' as const, volatility: 'HIGH' as const },
      { trend: 'SIDEWAYS' as const, volatility: 'HIGH' as const },
    ];
    const result = runStrategyBacktest(
      strategy,
      createCandles('LONG', 'TAKE_PROFIT', regimes),
      { initialCapital: 10000, feeRatePct: 0, slippagePct: 0 },
    );
    const passed = result.success && result.totalTrades === 0 && result.finalCapital === 10000;
    addTest(results, '목표 volatility 불일치 진입 차단', passed,
      passed ? 'NORMAL 변동성 신호에서 HIGH 전략의 신규 진입이 차단되었습니다.' : JSON.stringify({ errors: result.errors, trades: result.totalTrades, finalCapital: result.finalCapital }));
  } catch (error) {
    addTest(results, '목표 volatility 불일치 진입 차단', false, error instanceof Error ? error.message : '알 수 없는 오류');
  }

  // 신호 봉은 목표 레짐이지만 다음 봉에서 레짐이 바뀌어도 예약된 진입과 청산은 정상 처리한다.
  try {
    const regimes = [
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
      { trend: 'SIDEWAYS' as const, volatility: 'NORMAL' as const },
      { trend: 'UPTREND' as const, volatility: 'HIGH' as const },
      { trend: 'UPTREND' as const, volatility: 'HIGH' as const },
    ];
    const result = runStrategyBacktest(
      createStrategy('LONG_ONLY'),
      createCandles('LONG', 'TAKE_PROFIT', regimes),
      { initialCapital: 10000, feeRatePct: 0, slippagePct: 0 },
    );
    const passed = result.success && result.totalTrades === 1 && result.trades[0]?.entryRegime?.trend === 'SIDEWAYS' && result.trades[0]?.exitReason === 'TAKE_PROFIT';
    addTest(results, '레짐 변경 후 보유 포지션 청산', passed,
      passed ? '목표 레짐에서 발생한 신호로 진입한 포지션이 레짐 변경 후에도 정상 청산되었습니다.' : JSON.stringify({ errors: result.errors, trades: result.trades }));
  } catch (error) {
    addTest(results, '레짐 변경 후 보유 포지션 청산', false, error instanceof Error ? error.message : '알 수 없는 오류');
  }

  const passedCount = results.filter(
    (item) => item.passed,
  ).length;

  const failedCount = results.length - passedCount;

  return NextResponse.json(
    {
      success: failedCount === 0,
      summary: {
        total: results.length,
        passed: passedCount,
        failed: failedCount,
      },
      results,
      warning:
        '이 테스트는 가상 데이터 기반의 기본 검증입니다. 실거래 적합성이나 백테스트의 완전한 정확성을 보증하지 않습니다.',
    },
    {
      status: failedCount === 0 ? 200 : 500,
    },
  );
}
