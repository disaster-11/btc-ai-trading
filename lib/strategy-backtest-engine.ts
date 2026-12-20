
import type { StrategySpec } from './strategy-spec';
import { validateStrategySpec } from './strategy-spec';
import {
  evaluateStrategySignal,
  type StrategySignal,
} from './strategy-evaluator';
import type {
  StrategyCandleSnapshot,
} from './strategy-market-data';
import {
  validateStrategyCandleSequence,
} from './strategy-market-data';

export interface StrategyBacktestConfig {
  initialCapital: number;

  // 백분율 단위: 0.05 = 0.05%
  feeRatePct: number;

  // 백분율 단위: 0.02 = 0.02%
  slippagePct: number;
}

export interface StrategyBacktestTrade {
  tradeNumber: number;
  side: 'LONG' | 'SHORT';

  entryTime: number;
  exitTime: number;

  entryPrice: number;
  exitPrice: number;
  quantity: number;

  grossPnl: number;
  netPnl: number;

  fees: number;
  slippageCost: number;

  pnlPct: number;

  holdingBars: number;

  exitReason:
    | 'STOP_LOSS'
    | 'TAKE_PROFIT'
    | 'OPPOSITE_SIGNAL'
    | 'MAX_HOLDING'
    | 'END_OF_DATA';
}

export interface StrategyBacktestResult {
  success: boolean;
  errors: string[];

  initialCapital: number;
  finalCapital: number;

  totalReturnPct: number;
  maxDrawdownPct: number;

  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;

  profitFactor: number;

  totalFees: number;
  totalSlippageCost: number;

  trades: StrategyBacktestTrade[];
}

interface OpenPosition {
  side: 'LONG' | 'SHORT';
  entryTime: number;
  entryPrice: number;
  quantity: number;
  stopPrice: number;
  targetPrice: number;
  holdingBars: number;
  entrySlippageCost: number;
  entryFee: number;
}

const DEFAULT_CONFIG: StrategyBacktestConfig = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0.02,
};

function getNumber(
  value: number | null | undefined,
): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value)
  ) {
    return null;
  }

  return value;
}

function getExecutionPrice(
  rawPrice: number,
  side: 'LONG' | 'SHORT',
  isEntry: boolean,
  slippagePct: number,
): number {
  const slippage = slippagePct / 100;

  const isBuy =
    (side === 'LONG' && isEntry) ||
    (side === 'SHORT' && !isEntry);

  return isBuy
    ? rawPrice * (1 + slippage)
    : rawPrice * (1 - slippage);
}

function calculateFee(
  price: number,
  quantity: number,
  feeRatePct: number,
): number {
  return (
    price *
    quantity *
    (feeRatePct / 100)
  );
}

function calculateGrossPnl(
  position: OpenPosition,
  exitPrice: number,
): number {
  if (position.side === 'LONG') {
    return (
      (exitPrice - position.entryPrice) *
      position.quantity
    );
  }

  return (
    (position.entryPrice - exitPrice) *
    position.quantity
  );
}

function getExitPrice(
  position: OpenPosition,
  rawPrice: number,
  slippagePct: number,
): number {
  return getExecutionPrice(
    rawPrice,
    position.side,
    false,
    slippagePct,
  );
}

function createEmptyResult(
  initialCapital: number,
  errors: string[],
): StrategyBacktestResult {
  return {
    success: false,
    errors,
    initialCapital,
    finalCapital: initialCapital,
    totalReturnPct: 0,
    maxDrawdownPct: 0,
    totalTrades: 0,
    winningTrades: 0,
    losingTrades: 0,
    winRate: 0,
    profitFactor: 0,
    totalFees: 0,
    totalSlippageCost: 0,
    trades: [],
  };
}

export function runStrategyBacktest(
  strategy: StrategySpec,
  candles: StrategyCandleSnapshot[],
  config: Partial<StrategyBacktestConfig> = {},
): StrategyBacktestResult {
  const settings: StrategyBacktestConfig = {
    ...DEFAULT_CONFIG,
    ...config,
  };

  const initialCapital = settings.initialCapital;

  if (
    !Number.isFinite(initialCapital) ||
    initialCapital <= 0
  ) {
    return createEmptyResult(
      10000,
      ['초기 자본은 0보다 큰 유한한 숫자여야 합니다.'],
    );
  }

  if (
    !Number.isFinite(settings.feeRatePct) ||
    settings.feeRatePct < 0 ||
    settings.feeRatePct > 1
  ) {
    return createEmptyResult(
      initialCapital,
      ['수수료는 0~1% 범위여야 합니다.'],
    );
  }

  if (
    !Number.isFinite(settings.slippagePct) ||
    settings.slippagePct < 0 ||
    settings.slippagePct > 1
  ) {
    return createEmptyResult(
      initialCapital,
      ['슬리피지는 0~1% 범위여야 합니다.'],
    );
  }

  const strategyValidation = validateStrategySpec(strategy);

  if (!strategyValidation.valid) {
    return createEmptyResult(
      initialCapital,
      strategyValidation.errors,
    );
  }

  const candleValidation =
    validateStrategyCandleSequence(candles);

  if (!candleValidation.valid) {
    return createEmptyResult(
      initialCapital,
      candleValidation.errors,
    );
  }

  if (candles.length < 3) {
    return createEmptyResult(
      initialCapital,
      ['백테스트에는 최소 3개의 캔들이 필요합니다.'],
    );
  }

  let equity = initialCapital;
  let peakEquity = initialCapital;
  let maxDrawdownPct = 0;

  let totalFees = 0;
  let totalSlippageCost = 0;

  let grossProfit = 0;
  let grossLoss = 0;

  const trades: StrategyBacktestTrade[] = [];

  let position: OpenPosition | null = null;

  let pendingSignal: StrategySignal = null;

  function closePosition(
    rawExitPrice: number,
    exitTime: number,
    exitReason: StrategyBacktestTrade['exitReason'],
  ): void {
    if (!position) return;

    const exitPrice = getExitPrice(
      position,
      rawExitPrice,
      settings.slippagePct,
    );

    const grossPnl = calculateGrossPnl(
      position,
      exitPrice,
    );

    const exitFee = calculateFee(
      exitPrice,
      position.quantity,
      settings.feeRatePct,
    );

    const totalTradeFees =
      position.entryFee + exitFee;

    const exitSlippageCost =
      Math.abs(exitPrice - rawExitPrice) *
      position.quantity;

    const tradeSlippageCost =
      position.entrySlippageCost +
      exitSlippageCost;

    const netPnl =
      grossPnl - totalTradeFees;

    const entryNotional =
      position.entryPrice * position.quantity;

    const pnlPct =
      entryNotional > 0
        ? (netPnl / entryNotional) * 100
        : 0;

    equity += netPnl;

    totalFees += totalTradeFees;
    totalSlippageCost += tradeSlippageCost;

    if (netPnl > 0) {
      grossProfit += netPnl;
    } else if (netPnl < 0) {
      grossLoss += Math.abs(netPnl);
    }

    trades.push({
      tradeNumber: trades.length + 1,
      side: position.side,
      entryTime: position.entryTime,
      exitTime,
      entryPrice: position.entryPrice,
      exitPrice,
      quantity: position.quantity,
      grossPnl,
      netPnl,
      fees: totalTradeFees,
      slippageCost: tradeSlippageCost,
      pnlPct,
      holdingBars: position.holdingBars,
      exitReason,
    });

    position = null;
  }

  function updateDrawdown(): void {
    peakEquity = Math.max(peakEquity, equity);

    if (peakEquity <= 0) return;

    const drawdown =
      ((peakEquity - equity) / peakEquity) * 100;

    maxDrawdownPct = Math.max(
      maxDrawdownPct,
      drawdown,
    );
  }

  for (let i = 1; i < candles.length; i++) {
    const candle = candles[i];
    const market = candle.marketData;

    const open = getNumber(market.open);
    const high = getNumber(market.high);
    const low = getNumber(market.low);
    const close = getNumber(market.close);

    if (
      open === null ||
      high === null ||
      low === null ||
      close === null
    ) {
      return createEmptyResult(
        initialCapital,
        [`${i}번째 캔들의 가격 데이터가 유효하지 않습니다.`],
      );
    }

    // 1. 이전 봉 종가에서 발생한 신호를
    // 다음 봉 시가에 진입한다.
    if (!position && pendingSignal !== null) {
      const side = pendingSignal;

      const rawEntryPrice = open;

      const entryPrice = getExecutionPrice(
        rawEntryPrice,
        side,
        true,
        settings.slippagePct,
      );

      const positionCapital =
        equity *
        (strategy.risk.positionSizePct / 100);

      const quantity =
        positionCapital / entryPrice;

      if (
        Number.isFinite(quantity) &&
        quantity > 0 &&
        equity > 0
      ) {
        const stopLossPct =
          strategy.exit.stopLossPct;

        const takeProfitPct =
          strategy.exit.takeProfitPct;

        const stopPrice =
          side === 'LONG'
            ? entryPrice * (1 - stopLossPct)
            : entryPrice * (1 + stopLossPct);

        const targetPrice =
          side === 'LONG'
            ? entryPrice * (1 + takeProfitPct)
            : entryPrice * (1 - takeProfitPct);

        const entryFee = calculateFee(
          entryPrice,
          quantity,
          settings.feeRatePct,
        );

        const entrySlippageCost =
          Math.abs(entryPrice - rawEntryPrice) *
          quantity;

        position = {
          side,
          entryTime: candle.candleTime,
          entryPrice,
          quantity,
          stopPrice,
          targetPrice,
          holdingBars: 0,
          entrySlippageCost,
          entryFee,
        };
      }

      pendingSignal = null;
    }

    // 2. 보유 포지션의 손절·익절 검사
    if (position) {
      position.holdingBars += 1;

      let exitOccurred = false;

      if (position.side === 'LONG') {
        const stopHit = low <= position.stopPrice;
        const targetHit = high >= position.targetPrice;

        if (stopHit) {
          const rawExit =
            open <= position.stopPrice
              ? open
              : position.stopPrice;

          closePosition(
            rawExit,
            candle.candleTime,
            'STOP_LOSS',
          );

          exitOccurred = true;
        } else if (targetHit) {
          const rawExit =
            open >= position.targetPrice
              ? open
              : position.targetPrice;

          closePosition(
            rawExit,
            candle.candleTime,
            'TAKE_PROFIT',
          );

          exitOccurred = true;
        }
      } else {
        const stopHit = high >= position.stopPrice;
        const targetHit = low <= position.targetPrice;

        if (stopHit) {
          const rawExit =
            open >= position.stopPrice
              ? open
              : position.stopPrice;

          closePosition(
            rawExit,
            candle.candleTime,
            'STOP_LOSS',
          );

          exitOccurred = true;
        } else if (targetHit) {
          const rawExit =
            open <= position.targetPrice
              ? open
              : position.targetPrice;

          closePosition(
            rawExit,
            candle.candleTime,
            'TAKE_PROFIT',
          );

          exitOccurred = true;
        }
      }

      // 3. 손절·익절이 발생하지 않았다면
      // 반대 신호와 최대 보유 시간을 검사한다.
      if (position && !exitOccurred) {
        const pairIndex = i;

        const previous = candles[pairIndex - 1];

        const signalResult = evaluateStrategySignal(
          strategy,
          market,
          previous.marketData,
        );

        const oppositeSignal =
          (position.side === 'LONG' &&
            signalResult.signal === 'SHORT') ||
          (position.side === 'SHORT' &&
            signalResult.signal === 'LONG');

        if (
          strategy.exit.exitOnOppositeSignal &&
          oppositeSignal
        ) {
          closePosition(
            close,
            candle.candleTime,
            'OPPOSITE_SIGNAL',
          );
        } else if (
          position &&
          position.holdingBars >=
            strategy.exit.maxHoldingBars
        ) {
          closePosition(
            close,
            candle.candleTime,
            'MAX_HOLDING',
          );
        }
      }
    }

    // 4. 포지션이 없는 상태에서 현재 봉 종가 기준
    // 다음 봉 진입 신호를 계산한다.
    if (!position && i < candles.length - 1) {
      const previous = candles[i - 1];

      const signalResult = evaluateStrategySignal(
        strategy,
        market,
        previous.marketData,
      );

      pendingSignal = signalResult.signal;
    }

    updateDrawdown();
  }

  // 5. 마지막 데이터까지 보유한 포지션은
  // 마지막 종가에 강제 청산한다.
  if (position) {
    const lastCandle = candles[candles.length - 1];

    const lastClose = getNumber(
      lastCandle.marketData.close,
    );

    if (lastClose !== null) {
      closePosition(
        lastClose,
        lastCandle.candleTime,
        'END_OF_DATA',
      );

      updateDrawdown();
    }
  }

  const totalTrades = trades.length;

  const winningTrades = trades.filter(
    (trade) => trade.netPnl > 0,
  ).length;

  const losingTrades = trades.filter(
    (trade) => trade.netPnl < 0,
  ).length;

  const winRate =
    totalTrades > 0
      ? (winningTrades / totalTrades) * 100
      : 0;

  const profitFactor =
    grossLoss > 0
      ? grossProfit / grossLoss
      : grossProfit > 0
        ? Number.POSITIVE_INFINITY
        : 0;

  const totalReturnPct =
    ((equity - initialCapital) / initialCapital) * 100;

  return {
    success: true,
    errors: [],
    initialCapital,
    finalCapital: equity,
    totalReturnPct,
    maxDrawdownPct,
    totalTrades,
    winningTrades,
    losingTrades,
    winRate,
    profitFactor,
    totalFees,
    totalSlippageCost,
    trades,
  };
}
