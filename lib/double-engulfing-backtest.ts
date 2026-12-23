export interface OhlcvCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface BacktestTrade {
  number: number;
  side: 'LONG' | 'SHORT';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  targetPrice: number;
  stopPrice: number;
  isSGrade: boolean;
  netReturnPct: number;
  netPnl: number;
  exitReason: 'TAKE_PROFIT' | 'STOP_LOSS' | 'OB_CLOSE' | 'END_OF_DATA';
  marketRegime: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | 'UNKNOWN';
}

export interface BacktestSummary {
  strategy: 'V7_LONG' | 'V4_LONG_SHORT' | 'V4_LONG_SHORT_HARD_1PCT' | 'V4_LONG_SHORT_HARD_2PCT' | 'V4_TREND_FILTER' | 'V4_SHORT_DOWNTREND' | 'V4_LONG_UPTREND' | 'V4_NORMAL_SHORT_ALL' | 'V4_NORMAL_SHORT_DOWN' | 'V4_NORMAL_SHORT_SIDEWAYS' | 'V4_NORMAL_SHORT_DOWNSIDE' | 'V4_S_SHORT_DOWN' | 'V4_NORMAL_SHORT_ALL_SL_075' | 'V4_NORMAL_SHORT_ALL_SL_100' | 'V4_NORMAL_SHORT_ALL_SL_150';
  totalReturnPct: number;
  finalCapital: number;
  maxDrawdownPct: number;
  intrabarMaxDrawdownPct: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number | null;
  feesPaid: number;
  longTrades: number;
  shortTrades: number;
  ambiguousBars: number;
  trades: BacktestTrade[];
}

type Position = {
  side: 'LONG' | 'SHORT';
  entryIndex: number;
  entryTime: number;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  obBottom: number;
  isSGrade: boolean;
  quantity: number;
  entryFee: number;
  marketRegime: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | 'UNKNOWN';
};

type EngineConfig = {
  initialCapital: number;
  feeRatePct: number;
  slippagePct: number;
  shortFixedStopPct?: number;
};

const DEFAULT_CONFIG: EngineConfig = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0,
};

function bodyHigh(c: OhlcvCandle) {
  return Math.max(c.open, c.close);
}
function bodyLow(c: OhlcvCandle) {
  return Math.min(c.open, c.close);
}

function smaAt(values: number[], index: number, period: number): number | null {
  if (index + 1 < period) return null;
  let sum = 0;
  for (let i = index - period + 1; i <= index; i++) sum += values[i];
  return sum / period;
}

function marketRegimeAt(closes: number[], index: number): 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | 'UNKNOWN' {
  const currentSma20 = smaAt(closes, index, 20);
  const previousSma20 = smaAt(closes, index - 5, 20);
  if (currentSma20 === null || previousSma20 === null) return 'UNKNOWN';
  if (closes[index] > currentSma20 && currentSma20 > previousSma20) return 'UPTREND';
  if (closes[index] < currentSma20 && currentSma20 < previousSma20) return 'DOWNTREND';
  return 'SIDEWAYS';
}

function updatePivot(
  candles: OhlcvCandle[],
  index: number,
  length: number,
  previous: number | null,
  latest: number | null,
): { previous: number | null; latest: number | null } {
  const pivotIndex = index - length;
  if (pivotIndex < length) return { previous, latest };
  const pivot = candles[pivotIndex].low;
  for (let i = pivotIndex - length; i <= pivotIndex + length; i++) {
    if (i === pivotIndex) continue;
    if (candles[i].low <= pivot) return { previous, latest };
  }
  return { previous: latest, latest: pivot };
}

function isDoubleEngulfing(candles: OhlcvCandle[], i: number): boolean {
  if (i < 2) return false;
  const first = candles[i - 2];
  const middle = candles[i - 1];
  const current = candles[i];
  return (
    bodyHigh(middle) >= bodyHigh(first) &&
    bodyLow(middle) <= bodyLow(first) &&
    bodyHigh(current) >= bodyHigh(middle) &&
    bodyLow(current) <= bodyLow(middle)
  );
}

function isSGrade(
  candles: OhlcvCandle[],
  volumes: number[],
  index: number,
  multiplier: number,
): boolean {
  const middleAverage = smaAt(volumes, index - 1, 20);
  return middleAverage !== null &&
    candles[index - 1].volume >= middleAverage * multiplier;
}

function finishTrade(
  position: Position,
  candle: OhlcvCandle,
  exitPrice: number,
  reason: BacktestTrade['exitReason'],
  capital: number,
  feeRatePct: number,
  number: number,
): { capital: number; trade: BacktestTrade; fees: number } {
  const exitFee = exitPrice * position.quantity * feeRatePct / 100;
  const gross = position.side === 'LONG'
    ? (exitPrice - position.entryPrice) * position.quantity
    : (position.entryPrice - exitPrice) * position.quantity;
  const fees = position.entryFee + exitFee;
  const netPnl = gross - fees;
  const netReturnPct = position.entryPrice * position.quantity > 0
    ? netPnl / (position.entryPrice * position.quantity) * 100
    : 0;
  return {
    capital: capital + netPnl,
    fees,
    trade: {
      number,
      side: position.side,
      entryTime: position.entryTime,
      exitTime: candle.time,
      entryPrice: position.entryPrice,
      exitPrice,
      targetPrice: position.targetPrice,
      stopPrice: position.stopPrice,
      isSGrade: position.isSGrade,
      netReturnPct,
      netPnl,
      exitReason: reason,
      marketRegime: position.marketRegime,
    },
  };
}

function runEngine(
  candles: OhlcvCandle[],
  strategy: 'V7_LONG' | 'V4_LONG_SHORT' | 'V4_LONG_SHORT_HARD_1PCT' | 'V4_LONG_SHORT_HARD_2PCT' | 'V4_TREND_FILTER' | 'V4_SHORT_DOWNTREND' | 'V4_LONG_UPTREND' | 'V4_NORMAL_SHORT_ALL' | 'V4_NORMAL_SHORT_DOWN' | 'V4_NORMAL_SHORT_SIDEWAYS' | 'V4_NORMAL_SHORT_DOWNSIDE' | 'V4_S_SHORT_DOWN' | 'V4_NORMAL_SHORT_ALL_SL_075' | 'V4_NORMAL_SHORT_ALL_SL_100' | 'V4_NORMAL_SHORT_ALL_SL_150',
  config: Partial<EngineConfig> = {},
): BacktestSummary {
  const settings = { ...DEFAULT_CONFIG, ...config };
  let capital = settings.initialCapital;
  let peak = capital;
  let maxDrawdownPct = 0;
  let intrabarMaxDrawdownPct = 0;
  let feesPaid = 0;
  let grossWins = 0;
  let grossLosses = 0;
  let previousPivotLow: number | null = null;
  let latestPivotLow: number | null = null;
  let obTop: number | null = null;
  let obBottom: number | null = null;
  let obIsS = false;
  let obState: 0 | 1 | -1 | 2 = 2;
  let obCreatedTime: number | null = null;
  let position: Position | null = null;
  let ambiguousBars = 0;
  const trades: BacktestTrade[] = [];
  const volumes = candles.map((c) => c.volume);
  const closes = candles.map((c) => c.close);

  const pivotLength = strategy === 'V7_LONG' ? 10 : 20;
  const volumeMultiplier = strategy === 'V7_LONG' ? 1.5 : 1.5;
  const normalTargetPct = 0.85;
  const sTargetPct = 1.0;
  const fixedShortStopPct = settings.shortFixedStopPct ?? (strategy === 'V4_NORMAL_SHORT_ALL_SL_075' ? 0.75 : strategy === 'V4_NORMAL_SHORT_ALL_SL_100' ? 1.0 : strategy === 'V4_NORMAL_SHORT_ALL_SL_150' ? 1.5 : null);

  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i];

    const pivot = updatePivot(
      candles, i, pivotLength, previousPivotLow, latestPivotLow,
    );
    previousPivotLow = pivot.previous;
    latestPivotLow = pivot.latest;

    const uptrendV7 =
      previousPivotLow !== null &&
      latestPivotLow !== null &&
      latestPivotLow >= previousPivotLow * (1 - 0.005);
    const uptrendV4 =
      previousPivotLow !== null &&
      latestPivotLow !== null &&
      latestPivotLow > previousPivotLow;

    const pattern = isDoubleEngulfing(candles, i);
    const middle = candles[i - 1];
    const middleBodyPct = middle && middle.open > 0
      ? Math.abs(middle.close - middle.open) / middle.open * 100
      : 0;
    const bodyFilter = middleBodyPct >= 0.3;
    const oneHourOnly = true;

    const newPattern = i >= 2 && oneHourOnly && pattern && bodyFilter;

    if (newPattern) {
      obTop = bodyHigh(middle);
      obBottom = bodyLow(middle);
      obIsS = isSGrade(candles, volumes, i, volumeMultiplier);
      obState = 0;
      obCreatedTime = candle.time;
    }

    const expired = obCreatedTime !== null &&
      candle.time - obCreatedTime >= 24 * 60 * 60 * 1000;

    if (expired && obState !== 2) obState = 2;

    let longSignal = false;
    let shortSignal = false;

    if (
      !newPattern &&
      !expired &&
      obTop !== null &&
      obBottom !== null &&
      obState === 0
    ) {
      if (candle.close > obTop) obState = 1;
      else if (candle.close < obBottom) obState = -1;
    }

    if (
      !newPattern &&
      !expired &&
      obTop !== null &&
      obBottom !== null &&
      obState === 1
    ) {
      if (candle.close < obBottom) {
        obState = 2;
      } else if (candle.low <= obTop && candle.close > obTop) {
        longSignal = true;
        obState = 2;
      }
    }

    if (
      strategy !== 'V7_LONG' &&
      !newPattern &&
      !expired &&
      obTop !== null &&
      obBottom !== null &&
      obState === -1
    ) {
      if (candle.close > obTop) {
        obState = 2;
      } else if (candle.high >= obBottom && candle.close < obBottom) {
        if (!uptrendV4) shortSignal = true;
        obState = 2;
      }
    }

    const marketRegime = marketRegimeAt(closes, i);

    if (strategy === 'V4_TREND_FILTER') {
      longSignal = longSignal && marketRegime === 'UPTREND';
      shortSignal = shortSignal && marketRegime === 'DOWNTREND';
    } else if (strategy === 'V4_SHORT_DOWNTREND') {
      longSignal = false;
      shortSignal = shortSignal && marketRegime === 'DOWNTREND';
    } else if (strategy === 'V4_LONG_UPTREND') {
      longSignal = longSignal && marketRegime === 'UPTREND';
      shortSignal = false;
    }
    else if (strategy === 'V4_NORMAL_SHORT_ALL') {
      longSignal = false;
      shortSignal = shortSignal && !obIsS;
    } else if (strategy === 'V4_NORMAL_SHORT_DOWN') {
      longSignal = false;
      shortSignal = shortSignal && !obIsS && marketRegime === 'DOWNTREND';
    } else if (strategy === 'V4_NORMAL_SHORT_SIDEWAYS') {
      longSignal = false;
      shortSignal = shortSignal && !obIsS && marketRegime === 'SIDEWAYS';
    } else if (strategy === 'V4_NORMAL_SHORT_DOWNSIDE') {
      longSignal = false;
      shortSignal = shortSignal && !obIsS && (marketRegime === 'DOWNTREND' || marketRegime === 'SIDEWAYS');
    } else if (strategy === 'V4_S_SHORT_DOWN') {
      longSignal = false;
      shortSignal = shortSignal && obIsS && marketRegime === 'DOWNTREND';
    } else if (strategy === 'V4_NORMAL_SHORT_ALL_SL_075' || strategy === 'V4_NORMAL_SHORT_ALL_SL_100' || strategy === 'V4_NORMAL_SHORT_ALL_SL_150') {
      longSignal = false;
      shortSignal = shortSignal && !obIsS;
    }

    // V7 is long-only. A rejected HL signal still consumes its OB,
    // matching the supplied Pine code.
    if (
      strategy === 'V7_LONG' &&
      longSignal &&
      !uptrendV7
    ) {
      longSignal = false;
    }

    // Entry is at the confirmed signal candle close for both source scripts.
    // The signal candle's earlier high/low is not used for an exit.
    if (position === null && (longSignal || shortSignal)) {
      const side: 'LONG' | 'SHORT' = longSignal ? 'LONG' : 'SHORT';
      const entryPrice = side === 'LONG'
        ? candle.close * (1 + settings.slippagePct / 100)
        : candle.close * (1 - settings.slippagePct / 100);
      let targetPrice: number;
      let stopPrice: number;

      if (strategy === 'V7_LONG') {
        targetPrice = entryPrice * (1 + (obIsS ? sTargetPct : normalTargetPct) / 100);
        stopPrice = entryPrice * (1 - 1.0 / 100);
      } else if (side === 'LONG') {
        targetPrice = entryPrice * (1 + (obIsS ? sTargetPct : normalTargetPct) / 100);
        stopPrice = obBottom ?? candle.close;
      } else {
        targetPrice = entryPrice * (1 - (obIsS ? sTargetPct : normalTargetPct) / 100);
        stopPrice = fixedShortStopPct !== null
          ? entryPrice * (1 + fixedShortStopPct / 100)
          : obTop ?? candle.close;
      }


      const quantity = capital / entryPrice;
      const entryFee = entryPrice * quantity * settings.feeRatePct / 100;
      position = {
        side,
        entryIndex: i,
        entryTime: candle.time,
        entryPrice,
        stopPrice,
        targetPrice,
        obBottom: obBottom ?? candle.close,
        isSGrade: obIsS,
        quantity,
        entryFee,
        marketRegime,
      };
    }

    // Measure the adverse intrabar excursion before resolving this candle's exit.
    // The peak is the prior confirmed close-equity peak; candle ordering is unknown.
    if (position !== null && i > position.entryIndex) {
      const adverseRawPrice = position.side === 'LONG' ? candle.low : candle.high;
      const adverseFillPrice = position.side === 'LONG'
        ? adverseRawPrice * (1 - settings.slippagePct / 100)
        : adverseRawPrice * (1 + settings.slippagePct / 100);
      const adverseGross = position.side === 'LONG'
        ? (adverseFillPrice - position.entryPrice) * position.quantity
        : (position.entryPrice - adverseFillPrice) * position.quantity;
      const adverseEquity = capital + adverseGross - position.entryFee -
        (adverseFillPrice * position.quantity * settings.feeRatePct / 100);
      if (peak > 0) {
        intrabarMaxDrawdownPct = Math.max(intrabarMaxDrawdownPct, (peak - adverseEquity) / peak * 100);
      }
    }

    // Do not evaluate exit against the signal candle's pre-entry high/low.
    if (position !== null && i > position.entryIndex) {
      let exitPrice: number | null = null;
      let exitReason: BacktestTrade['exitReason'] | null = null;

      if (strategy === 'V7_LONG') {
        const stopHit = candle.low <= position.stopPrice;
        const targetHit = candle.high >= position.targetPrice;
        if (stopHit && targetHit) ambiguousBars++;
        if (stopHit) {
          exitPrice = candle.open <= position.stopPrice ? candle.open : position.stopPrice;
          exitReason = 'STOP_LOSS';
        } else if (targetHit) {
          exitPrice = candle.open >= position.targetPrice ? candle.open : position.targetPrice;
          exitReason = 'TAKE_PROFIT';
        } else if (candle.close < position.obBottom) {
          exitPrice = candle.close;
          exitReason = 'OB_CLOSE';
        }
      } else if (position.side === 'LONG') {
        const hardStopPrice = position.entryPrice * (strategy === 'V4_LONG_SHORT_HARD_2PCT' ? 0.98 : 0.99);
        const hardStopHit = (strategy === 'V4_LONG_SHORT_HARD_1PCT' || strategy === 'V4_LONG_SHORT_HARD_2PCT') && candle.low <= hardStopPrice;
        const obStopHit = candle.close <= position.stopPrice;
        const targetHit = candle.high >= position.targetPrice;
        if ((hardStopHit || obStopHit) && targetHit) ambiguousBars++;
        if (hardStopHit) {
          exitPrice = candle.open <= hardStopPrice ? candle.open : hardStopPrice;
          exitReason = 'STOP_LOSS';
        } else if (obStopHit) {
          exitPrice = candle.close;
          exitReason = 'STOP_LOSS';
        } else if (targetHit) {
          exitPrice = position.targetPrice;
          exitReason = 'TAKE_PROFIT';
        }
      } else {
        const hardStopPrice = strategy === 'V4_LONG_SHORT_HARD_2PCT'
          ? position.entryPrice * 1.02
          : strategy === 'V4_LONG_SHORT_HARD_1PCT'
            ? position.entryPrice * 1.01
            : position.stopPrice;
        const hardStopHit = (strategy === 'V4_LONG_SHORT_HARD_1PCT' || strategy === 'V4_LONG_SHORT_HARD_2PCT' || strategy === 'V4_NORMAL_SHORT_ALL_SL_075' || strategy === 'V4_NORMAL_SHORT_ALL_SL_100' || strategy === 'V4_NORMAL_SHORT_ALL_SL_150') && candle.high >= hardStopPrice;
        const obStopHit = candle.close >= position.stopPrice;
        const targetHit = candle.low <= position.targetPrice;
        if ((hardStopHit || obStopHit) && targetHit) ambiguousBars++;
        if (hardStopHit) {
          exitPrice = candle.open >= hardStopPrice ? candle.open : hardStopPrice;
          exitReason = 'STOP_LOSS';
        } else if (obStopHit) {
          exitPrice = candle.close;
          exitReason = 'STOP_LOSS';
        } else if (targetHit) {
          exitPrice = position.targetPrice;
          exitReason = 'TAKE_PROFIT';
        }
      }

      if (exitPrice !== null && exitReason !== null) {
        const slippedExitPrice = position.side === 'LONG'
          ? exitPrice * (1 - settings.slippagePct / 100)
          : exitPrice * (1 + settings.slippagePct / 100);
        const closed = finishTrade(
          position, candle, slippedExitPrice, exitReason,
          capital, settings.feeRatePct, trades.length + 1,
        );
        capital = closed.capital;
        feesPaid += closed.fees;
        if (closed.trade.netPnl > 0) grossWins += closed.trade.netPnl;
        else grossLosses += Math.abs(closed.trade.netPnl);
        trades.push(closed.trade);
        position = null;
      }
    }

    const closeMarkPrice = position
      ? (position.side === 'LONG'
          ? candle.close * (1 - settings.slippagePct / 100)
          : candle.close * (1 + settings.slippagePct / 100))
      : candle.close;
    const markedEquity = position
      ? capital + (
          position.side === 'LONG'
            ? (closeMarkPrice - position.entryPrice) * position.quantity
            : (position.entryPrice - closeMarkPrice) * position.quantity
        ) - position.entryFee - (closeMarkPrice * position.quantity * settings.feeRatePct / 100)
      : capital;
    peak = Math.max(peak, markedEquity);
    if (peak > 0) {
      maxDrawdownPct = Math.max(maxDrawdownPct, (peak - markedEquity) / peak * 100);
    }
  }

  if (position !== null && candles.length > 0) {
    const last = candles[candles.length - 1];
    const finalExitPrice = position.side === 'LONG'
      ? last.close * (1 - settings.slippagePct / 100)
      : last.close * (1 + settings.slippagePct / 100);
    const closed = finishTrade(
      position, last, finalExitPrice, 'END_OF_DATA',
      capital, settings.feeRatePct, trades.length + 1,
    );
    capital = closed.capital;
    feesPaid += closed.fees;
    if (closed.trade.netPnl > 0) grossWins += closed.trade.netPnl;
    else grossLosses += Math.abs(closed.trade.netPnl);
    trades.push(closed.trade);
  }

  const wins = trades.filter((t) => t.netPnl > 0).length;
  const losses = trades.filter((t) => t.netPnl < 0).length;
  const longTrades = trades.filter((t) => t.side === 'LONG').length;
  const shortTrades = trades.filter((t) => t.side === 'SHORT').length;

  return {
    strategy,
    totalReturnPct: (capital / settings.initialCapital - 1) * 100,
    finalCapital: capital,
    maxDrawdownPct,
    intrabarMaxDrawdownPct,
    totalTrades: trades.length,
    wins,
    losses,
    winRatePct: trades.length ? wins / trades.length * 100 : 0,
    profitFactor: grossLosses > 0 ? grossWins / grossLosses : null,
    feesPaid,
    longTrades,
    shortTrades,
    ambiguousBars,
    trades,
  };
}

export function runNormalShortFixedStopBacktest(
  candles: OhlcvCandle[],
  stopPct: number,
  config: Partial<EngineConfig> = {},
): BacktestSummary {
  if (!Number.isFinite(stopPct) || stopPct <= 0 || stopPct > 10) {
    throw new Error('고정 손절 폭은 0 초과 10 이하의 숫자여야 합니다.');
  }
  return runEngine(candles, 'V4_NORMAL_SHORT_ALL_SL_150', { ...config, shortFixedStopPct: stopPct });
}

export function runNormalShortSl150Backtest(
  candles: OhlcvCandle[],
  config: Partial<EngineConfig> = {},
): BacktestSummary {
  return runNormalShortFixedStopBacktest(candles, 1.5, config);
}

export function runDoubleEngulfingComparison(
  candles: OhlcvCandle[],
  config: Partial<EngineConfig> = {},
) {
  if (candles.length < 100) {
    throw new Error('백테스트에는 최소 100개 이상의 1시간봉이 필요합니다.');
  }
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].time <= candles[i - 1].time) {
      throw new Error('캔들 시간순서가 올바르지 않거나 중복되었습니다.');
    }
  }
  return {
    v7: runEngine(candles, 'V7_LONG', config),
    v4: runEngine(candles, 'V4_LONG_SHORT', config),
    v4HardStop1Pct: runEngine(candles, 'V4_LONG_SHORT_HARD_1PCT', config),
    v4HardStop2Pct: runEngine(candles, 'V4_LONG_SHORT_HARD_2PCT', config),
    v4TrendFilter: runEngine(candles, 'V4_TREND_FILTER', config),
    v4ShortDowntrend: runEngine(candles, 'V4_SHORT_DOWNTREND', config),
    v4LongUptrend: runEngine(candles, 'V4_LONG_UPTREND', config),
    v4NormalShortAll: runEngine(candles, 'V4_NORMAL_SHORT_ALL', config),
    v4NormalShortDown: runEngine(candles, 'V4_NORMAL_SHORT_DOWN', config),
    v4NormalShortSideways: runEngine(candles, 'V4_NORMAL_SHORT_SIDEWAYS', config),
    v4NormalShortDownside: runEngine(candles, 'V4_NORMAL_SHORT_DOWNSIDE', config),
    v4SShortDown: runEngine(candles, 'V4_S_SHORT_DOWN', config),
    v4NormalShortSl075: runEngine(candles, 'V4_NORMAL_SHORT_ALL_SL_075', config),
    v4NormalShortSl100: runEngine(candles, 'V4_NORMAL_SHORT_ALL_SL_100', config),
    v4NormalShortSl150: runEngine(candles, 'V4_NORMAL_SHORT_ALL_SL_150', config),
  };
}
