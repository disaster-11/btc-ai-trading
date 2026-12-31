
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
  feeRatePct: number;
  slippagePct: number;
  applyTargetRegimeFilter?: boolean;
  /** Minimum full candles to wait after an exit before scheduling another entry. */
  entryCooldownBars?: number;
}

export interface StrategyBacktestTrade {
  tradeNumber: number;
  side: 'LONG' | 'SHORT';
  entryRegime: { trend: string; volatility: string } | null;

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

  // 손실 거래가 없는 경우 null
  // 수익 거래만 있다면 PF는 사실상 무한대다.
  profitFactor: number | null;

  totalFees: number;
  totalSlippageCost: number;
  entryRegimeBreakdown: Array<{
    trend: string;
    volatility: string;
    trades: number;
    wins: number;
    losses: number;
    netPnl: number;
  }>;

  trades: StrategyBacktestTrade[];
}

interface OpenPosition {
  side: 'LONG' | 'SHORT';

  entryTime: number;
  entryRegime: { trend: string; volatility: string } | null;
  rawEntryPrice: number;
  entryPrice: number;

  quantity: number;

  stopPrice: number;
  targetPrice: number;

  holdingBars: number;

  entryFee: number;
  entrySlippageCost: number;
}

const DEFAULT_CONFIG: StrategyBacktestConfig = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0.02,
  applyTargetRegimeFilter: true,
  entryCooldownBars: 2,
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
  return price * quantity * (feeRatePct / 100);
}

function calculateRawGrossPnl(
  position: OpenPosition,
  rawExitPrice: number,
): number {
  if (position.side === 'LONG') {
    return (
      (rawExitPrice - position.rawEntryPrice) *
      position.quantity
    );
  }

  return (
    (position.rawEntryPrice - rawExitPrice) *
    position.quantity
  );
}

function calculateExitSlippage(
  rawExitPrice: number,
  executionExitPrice: number,
  quantity: number,
): number {
  return (
    Math.abs(executionExitPrice - rawExitPrice) *
    quantity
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
    profitFactor: null,
    totalFees: 0,
    totalSlippageCost: 0,
    entryRegimeBreakdown: [],
    trades: [],
  };
}

function validateMarketCandles(
  candles: StrategyCandleSnapshot[],
): string[] {
  const errors: string[] = [];

  for (let i = 0; i < candles.length; i++) {
    const market = candles[i].marketData;

    const open = getNumber(market.open);
    const high = getNumber(market.high);
    const low = getNumber(market.low);
    const close = getNumber(market.close);
    const volume = getNumber(market.volume);

    if (
      open === null ||
      high === null ||
      low === null ||
      close === null ||
      volume === null
    ) {
      errors.push(
        `${i}번째 캔들에 필수 가격 또는 거래량 데이터가 없습니다.`,
      );
      break;
    }

    if (
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0 ||
      volume < 0 ||
      high < low ||
      high < open ||
      high < close ||
      low > open ||
      low > close
    ) {
      errors.push(
        `${i}번째 캔들의 OHLCV 데이터가 비정상적입니다.`,
      );
      break;
    }
  }

  return errors;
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
  const entryCooldownBars = settings.entryCooldownBars ?? 2;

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

  if (
    !Number.isInteger(entryCooldownBars) ||
    entryCooldownBars < 0 ||
    entryCooldownBars > 100
  ) {
    return createEmptyResult(
      initialCapital,
      ['재진입 대기 봉 수는 0~100 사이의 정수여야 합니다.'],
    );
  }

  const strategyValidation = validateStrategySpec(strategy);

  if (!strategyValidation.valid) {
    return createEmptyResult(
      initialCapital,
      strategyValidation.errors,
    );
  }

  const sequenceValidation =
    validateStrategyCandleSequence(candles);

  if (!sequenceValidation.valid) {
    return createEmptyResult(
      initialCapital,
      sequenceValidation.errors,
    );
  }

  const marketErrors = validateMarketCandles(candles);

  if (marketErrors.length > 0) {
    return createEmptyResult(
      initialCapital,
      marketErrors,
    );
  }

  if (candles.length < 3) {
    return createEmptyResult(
      initialCapital,
      ['백테스트에는 최소 3개의 캔들이 필요합니다.'],
    );
  }

  // 실제 확정 자본
  let equity = initialCapital;
  let currentBarIndex = 0;
  let cooldownUntilIndex = 0;

  // 미실현 손익을 포함한 최고 자산
  let peakEquity = initialCapital;
  let maxDrawdownPct = 0;

  let totalFees = 0;
  let totalSlippageCost = 0;

  let grossProfit = 0;
  let grossLoss = 0;

  const trades: StrategyBacktestTrade[] = [];

  let position: OpenPosition | null = null;
  let pendingSignal: StrategySignal = null;

  function updateDrawdown(
    markedEquity: number,
  ): void {
    if (!Number.isFinite(markedEquity)) return;

    peakEquity = Math.max(
      peakEquity,
      markedEquity,
    );

    if (peakEquity <= 0) return;

    const drawdown =
      ((peakEquity - markedEquity) / peakEquity) * 100;

    maxDrawdownPct = Math.max(
      maxDrawdownPct,
      drawdown,
    );
  }

  // 현재 종가에 청산한다고 가정한 평가 자산.
  // 미실현 손익, 진입 수수료, 예상 청산 수수료,
  // 진입 및 청산 슬리피지를 모두 반영한다.
  function calculateMarkedEquity(
    rawClose: number,
  ): number {
    if (!position) return equity;

    const estimatedExitPrice = getExecutionPrice(
      rawClose,
      position.side,
      false,
      settings.slippagePct,
    );

    const rawGrossPnl = calculateRawGrossPnl(
      position,
      rawClose,
    );

    const estimatedExitFee = calculateFee(
      estimatedExitPrice,
      position.quantity,
      settings.feeRatePct,
    );

    const estimatedExitSlippage = calculateExitSlippage(
      rawClose,
      estimatedExitPrice,
      position.quantity,
    );

    return (
      equity +
      rawGrossPnl -
      position.entryFee -
      estimatedExitFee -
      position.entrySlippageCost -
      estimatedExitSlippage
    );
  }

  function closePosition(
    rawExitPrice: number,
    exitTime: number,
    exitReason: StrategyBacktestTrade['exitReason'],
  ): void {
    if (!position) return;

    const currentPosition = position;

    const executionExitPrice = getExecutionPrice(
      rawExitPrice,
      currentPosition.side,
      false,
      settings.slippagePct,
    );

    // 시장 가격 자체의 손익
    const grossPnl = calculateRawGrossPnl(
      currentPosition,
      rawExitPrice,
    );

    const exitFee = calculateFee(
      executionExitPrice,
      currentPosition.quantity,
      settings.feeRatePct,
    );

    const tradeFees =
      currentPosition.entryFee + exitFee;

    const exitSlippageCost = calculateExitSlippage(
      rawExitPrice,
      executionExitPrice,
      currentPosition.quantity,
    );

    const tradeSlippageCost =
      currentPosition.entrySlippageCost +
      exitSlippageCost;

    // 슬리피지와 수수료를 각각 한 번만 차감
    const netPnl =
      grossPnl -
      tradeFees -
      tradeSlippageCost;

    const entryNotional =
      currentPosition.entryPrice *
      currentPosition.quantity;

    const pnlPct =
      entryNotional > 0
        ? (netPnl / entryNotional) * 100
        : 0;

    equity += netPnl;

    totalFees += tradeFees;
    totalSlippageCost += tradeSlippageCost;

    if (netPnl > 0) {
      grossProfit += netPnl;
    } else if (netPnl < 0) {
      grossLoss += Math.abs(netPnl);
    }

    trades.push({
      tradeNumber: trades.length + 1,
      side: currentPosition.side,
      entryRegime: currentPosition.entryRegime,
      entryTime: currentPosition.entryTime,
      exitTime,
      entryPrice: currentPosition.entryPrice,
      exitPrice: executionExitPrice,
      quantity: currentPosition.quantity,
      grossPnl,
      netPnl,
      fees: tradeFees,
      slippageCost: tradeSlippageCost,
      pnlPct,
      holdingBars: currentPosition.holdingBars,
      exitReason,
    });

    position = null;
    cooldownUntilIndex = currentBarIndex + entryCooldownBars;
  }

  for (let i = 1; i < candles.length; i++) {
    currentBarIndex = i;
    const candle = candles[i];
    const previousCandle = candles[i - 1];

    const market = candle.marketData;

    const open = market.open as number;
    const high = market.high as number;
    const low = market.low as number;
    const close = market.close as number;

    // 1. 직전 봉에서 확정된 신호를
    // 현재 봉 시가에 실행한다.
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
        equity > 0 &&
        Number.isFinite(quantity) &&
        quantity > 0 &&
        Number.isFinite(entryPrice)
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
          entryRegime: previousCandle.regime ?? null,
          rawEntryPrice,
          entryPrice,
          quantity,
          stopPrice,
          targetPrice,
          holdingBars: 0,
          entryFee,
          entrySlippageCost,
        };
      }

      pendingSignal = null;
    }

    // 2. 현재 봉의 고가·저가로 손절과 익절 검사
    if (position) {
      position.holdingBars += 1;

      if (position.side === 'LONG') {
        const stopHit = low <= position.stopPrice;
        const targetHit = high >= position.targetPrice;

        // 같은 봉에서 둘 다 터치하면 손절 우선
        if (stopHit) {
          const rawExitPrice =
            open <= position.stopPrice
              ? open
              : position.stopPrice;

          closePosition(
            rawExitPrice,
            candle.candleTime,
            'STOP_LOSS',
          );
        } else if (targetHit) {
          const rawExitPrice =
            open >= position.targetPrice
              ? open
              : position.targetPrice;

          closePosition(
            rawExitPrice,
            candle.candleTime,
            'TAKE_PROFIT',
          );
        }
      } else {
        const stopHit = high >= position.stopPrice;
        const targetHit = low <= position.targetPrice;

        if (stopHit) {
          const rawExitPrice =
            open >= position.stopPrice
              ? open
              : position.stopPrice;

          closePosition(
            rawExitPrice,
            candle.candleTime,
            'STOP_LOSS',
          );
        } else if (targetHit) {
          const rawExitPrice =
            open <= position.targetPrice
              ? open
              : position.targetPrice;

          closePosition(
            rawExitPrice,
            candle.candleTime,
            'TAKE_PROFIT',
          );
        }
      }
    }

    // 3. 손절·익절이 없으면 종가 기준 추가 청산 검사
    if (position) {
      const signalResult = evaluateStrategySignal(
        strategy,
        market,
        previousCandle.marketData,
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

    // 4. 현재 봉 종가에서 신호를 계산하고
    // 다음 봉 시가에 진입하도록 예약한다.
    if (
      !position &&
      i < candles.length - 1 &&
      i >= cooldownUntilIndex
    ) {
      const target = strategy.targetRegime;
      const regime = candle.regime;
      const matchesTrend = target.trend === regime?.trend;
      const matchesVolatility = target.volatility === regime?.volatility;
      const regimeAllowsEntry =
        settings.applyTargetRegimeFilter === false ||
        Boolean(regime && matchesTrend && matchesVolatility);

      const signalResult = evaluateStrategySignal(
        strategy,
        market,
        previousCandle.marketData,
      );

      pendingSignal = regimeAllowsEntry ? signalResult.signal : null;
    }

    // 5. 미실현 손익까지 반영해 MDD 계산
    updateDrawdown(
      calculateMarkedEquity(close),
    );
  }

  // 6. 데이터 마지막 봉에서 남은 포지션 강제 청산
  if (position) {
    const lastCandle = candles[candles.length - 1];

    const lastClose = lastCandle.marketData.close as number;

    closePosition(
      lastClose,
      lastCandle.candleTime,
      'END_OF_DATA',
    );

    updateDrawdown(equity);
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
      : null;

  const totalReturnPct =
    ((equity - initialCapital) / initialCapital) * 100;

  const regimeBuckets = new Map<string, {
    trend: string;
    volatility: string;
    trades: number;
    wins: number;
    losses: number;
    netPnl: number;
  }>();
  for (const trade of trades) {
    if (!trade.entryRegime) continue;
    const key = `${trade.entryRegime.trend}|${trade.entryRegime.volatility}`;
    const bucket = regimeBuckets.get(key) ?? {
      trend: trade.entryRegime.trend,
      volatility: trade.entryRegime.volatility,
      trades: 0,
      wins: 0,
      losses: 0,
      netPnl: 0,
    };
    bucket.trades += 1;
    if (trade.netPnl > 0) bucket.wins += 1;
    if (trade.netPnl < 0) bucket.losses += 1;
    bucket.netPnl += trade.netPnl;
    regimeBuckets.set(key, bucket);
  }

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
    entryRegimeBreakdown: Array.from(regimeBuckets.values()),
    trades,
  };
}
