
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

type Side = 'LONG' | 'SHORT';

type Candle = {
  candle_time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  ema_20: number | null;
  ema_50: number | null;
  ema_200: number | null;
  rsi_14: number | null;
};

type Position = {
  side: Side;
  entryTime: number;
  entryPrice: number;
  quantity: number;
  entryFee: number;
  entrySlippage: number;
  stopPrice: number;
  targetPrice: number;
  entryReason: string;
};

type Trade = {
  tradeNumber: number;
  side: Side;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  netPnl: number;
  pnlPct: number;
  fees: number;
  slippage: number;
  entryReason: string;
  exitReason: string;
};

function num(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function validCandle(c: Candle): boolean {
  return (
    c.candle_time > 0 &&
    c.open > 0 &&
    c.high > 0 &&
    c.low > 0 &&
    c.close > 0 &&
    c.high >= c.low &&
    c.high >= c.open &&
    c.high >= c.close &&
    c.low <= c.open &&
    c.low <= c.close
  );
}

function getSignal(c: Candle): Side | null {
  if (
    c.ema_20 === null ||
    c.ema_50 === null ||
    c.ema_200 === null ||
    c.rsi_14 === null
  ) {
    return null;
  }

  if (
    c.ema_20 > c.ema_50 &&
    c.ema_50 > c.ema_200 &&
    c.rsi_14 > 50
  ) {
    return 'LONG';
  }

  if (
    c.ema_20 < c.ema_50 &&
    c.ema_50 < c.ema_200 &&
    c.rsi_14 < 50
  ) {
    return 'SHORT';
  }

  return null;
}


const ONE_HOUR_MS = 60 * 60 * 1000;

type IntrabarExit = {
  rawExitPrice: number;
  reason: string;
  resolved: boolean;
};

function resolveAmbiguousExitWithHourlyData(
  position: Position,
  parentCandle: Candle,
  hourlyByTime: Map<number, Candle>,
  parentTimeframeMs: number,
): IntrabarExit {
  const expectedHours = parentTimeframeMs / ONE_HOUR_MS;
  const hourlyCandles: Candle[] = [];

  // 하위 시간봉이 하나라도 빠져 있으면 순서를 추정하지 않는다.
  for (let hour = 0; hour < expectedHours; hour++) {
    const timestamp = parentCandle.candle_time + hour * ONE_HOUR_MS;
    const hourlyCandle = hourlyByTime.get(timestamp);

    if (hourlyCandle === undefined || !validCandle(hourlyCandle)) {
      return {
        rawExitPrice: position.stopPrice,
        reason: 'STOP_LOSS',
        resolved: false,
      };
    }

    hourlyCandles.push(hourlyCandle);
  }

  // 1시간봉을 시간순으로 확인한다. 최초 청산 조건만 사용한다.
  for (const hourlyCandle of hourlyCandles) {
    if (position.side === 'LONG') {
      if (hourlyCandle.open <= position.stopPrice) {
        return {
          rawExitPrice: hourlyCandle.open,
          reason: 'STOP_LOSS_GAP',
          resolved: true,
        };
      }

      if (hourlyCandle.open >= position.targetPrice) {
        return {
          rawExitPrice: hourlyCandle.open,
          reason: 'TAKE_PROFIT_GAP',
          resolved: true,
        };
      }

      const stopTouched = hourlyCandle.low <= position.stopPrice;
      const targetTouched = hourlyCandle.high >= position.targetPrice;

      if (stopTouched && targetTouched) {
        return {
          rawExitPrice: position.stopPrice,
          reason: 'STOP_LOSS',
          resolved: false,
        };
      }

      if (stopTouched) {
        return {
          rawExitPrice: position.stopPrice,
          reason: 'STOP_LOSS',
          resolved: true,
        };
      }

      if (targetTouched) {
        return {
          rawExitPrice: position.targetPrice,
          reason: 'TAKE_PROFIT',
          resolved: true,
        };
      }
    } else {
      if (hourlyCandle.open >= position.stopPrice) {
        return {
          rawExitPrice: hourlyCandle.open,
          reason: 'STOP_LOSS_GAP',
          resolved: true,
        };
      }

      if (hourlyCandle.open <= position.targetPrice) {
        return {
          rawExitPrice: hourlyCandle.open,
          reason: 'TAKE_PROFIT_GAP',
          resolved: true,
        };
      }

      const stopTouched = hourlyCandle.high >= position.stopPrice;
      const targetTouched = hourlyCandle.low <= position.targetPrice;

      if (stopTouched && targetTouched) {
        return {
          rawExitPrice: position.stopPrice,
          reason: 'STOP_LOSS',
          resolved: false,
        };
      }

      if (stopTouched) {
        return {
          rawExitPrice: position.stopPrice,
          reason: 'STOP_LOSS',
          resolved: true,
        };
      }

      if (targetTouched) {
        return {
          rawExitPrice: position.targetPrice,
          reason: 'TAKE_PROFIT',
          resolved: true,
        };
      }
    }
  }

  // 상위 봉에서는 양쪽 가격을 터치했는데 1시간봉에서 찾지 못하면
  // 데이터 불일치로 보고 보수적으로 손절 처리한다.
  return {
    rawExitPrice: position.stopPrice,
    reason: 'STOP_LOSS',
    resolved: false,
  };
}

function createPosition(
  candle: Candle,
  side: Side,
  capital: number,
  feeRate: number,
  slippageRate: number,
  stopLossPct: number,
  takeProfitPct: number,
): Position | null {
  const rawEntryPrice = candle.open;

  const entryPrice =
    side === 'LONG'
      ? rawEntryPrice * (1 + slippageRate)
      : rawEntryPrice * (1 - slippageRate);

  const quantity = capital / entryPrice;

  const entryFee = entryPrice * quantity * feeRate;

  const entrySlippage =
    Math.abs(entryPrice - rawEntryPrice) * quantity;

  if (
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    !Number.isFinite(entryFee) ||
    entryFee >= capital
  ) {
    return null;
  }

  return {
    side,
    entryTime: candle.candle_time,
    entryPrice,
    quantity,
    entryFee,
    entrySlippage,
    stopPrice:
      side === 'LONG'
        ? entryPrice * (1 - stopLossPct)
        : entryPrice * (1 + stopLossPct),
    targetPrice:
      side === 'LONG'
        ? entryPrice * (1 + takeProfitPct)
        : entryPrice * (1 - takeProfitPct),
    entryReason:
      side === 'LONG'
        ? 'NEW_BULLISH_SIGNAL'
        : 'NEW_BEARISH_SIGNAL',
  };
}

function closePosition(
  position: Position,
  candle: Candle,
  rawExitPrice: number,
  reason: string,
  feeRate: number,
  slippageRate: number,
  tradeNumber: number,
): {
  trade: Trade;
  exitFee: number;
  exitSlippage: number;
} {
  const exitPrice =
    position.side === 'LONG'
      ? rawExitPrice * (1 - slippageRate)
      : rawExitPrice * (1 + slippageRate);

  const exitSlippage =
    Math.abs(exitPrice - rawExitPrice) * position.quantity;

  const grossPnl =
    position.side === 'LONG'
      ? (exitPrice - position.entryPrice) * position.quantity
      : (position.entryPrice - exitPrice) * position.quantity;

  const exitFee = exitPrice * position.quantity * feeRate;

  const totalTradeFees = position.entryFee + exitFee;

  const netPnl = grossPnl - totalTradeFees;

  const trade: Trade = {
    tradeNumber,
    side: position.side,
    entryTime: position.entryTime,
    exitTime: candle.candle_time,
    entryPrice: position.entryPrice,
    exitPrice,
    quantity: position.quantity,
    grossPnl,
    netPnl,
    pnlPct:
      (netPnl / (position.entryPrice * position.quantity)) * 100,
    fees: totalTradeFees,
    slippage: position.entrySlippage + exitSlippage,
    entryReason: position.entryReason,
    exitReason: reason,
  };

  return {
    trade,
    exitFee,
    exitSlippage,
  };
}

function calculateMetrics(
  trades: Trade[],
  initialCapital: number,
  finalCapital: number,
  maxDrawdown: number,
) {
  const winners = trades.filter((trade) => trade.netPnl > 0);
  const losers = trades.filter((trade) => trade.netPnl < 0);

  const grossProfit = winners.reduce(
    (sum, trade) => sum + trade.netPnl,
    0,
  );

  const grossLoss = Math.abs(
    losers.reduce((sum, trade) => sum + trade.netPnl, 0),
  );

  return {
    totalTrades: trades.length,
    winningTrades: winners.length,
    losingTrades: losers.length,
    winRate:
      trades.length > 0
        ? (winners.length / trades.length) * 100
        : 0,
    profitFactor:
      grossLoss > 0
        ? grossProfit / grossLoss
        : grossProfit > 0
          ? null
          : 0,
    totalReturnPct:
      ((finalCapital - initialCapital) / initialCapital) * 100,
    maxDrawdownPct: maxDrawdown,
  };
}

export async function POST(request: NextRequest) {
  let runId: number | null = null;

  try {
    // 1. 관리자 인증
    const secret = request.headers.get('x-history-import-secret');

    if (
      !process.env.HISTORY_IMPORT_SECRET ||
      secret !== process.env.HISTORY_IMPORT_SECRET
    ) {
      return NextResponse.json(
        {
          success: false,
          message: 'Unauthorized.',
        },
        { status: 401 },
      );
    }

    const body = await request.json();

    const initialCapital = num(body.initialCapital ?? 10000);
    const feeRate = num(body.feeRate ?? 0.0005);
    const slippageRate = num(body.slippageRate ?? 0.0005);
    const stopLossPct = num(body.stopLossPct ?? 0.02);
    const takeProfitPct = num(body.takeProfitPct ?? 0.04);

    const timeframe = body.timeframe ?? '1H';

    const startTime =
      body.startTime === undefined ||
      body.startTime === null ||
      body.startTime === ''
        ? null
        : Number(body.startTime);

    const endTime =
      body.endTime === undefined ||
      body.endTime === null ||
      body.endTime === ''
        ? null
        : Number(body.endTime);

    if (
      !Number.isFinite(initialCapital) ||
      !Number.isFinite(feeRate) ||
      !Number.isFinite(slippageRate) ||
      !Number.isFinite(stopLossPct) ||
      !Number.isFinite(takeProfitPct) ||
      initialCapital <= 0 ||
      feeRate < 0 ||
      feeRate > 0.05 ||
      slippageRate < 0 ||
      slippageRate > 0.05 ||
      stopLossPct <= 0 ||
      stopLossPct > 1 ||
      takeProfitPct <= 0 ||
      takeProfitPct > 1 ||
      !['1H', '4H', '1D'].includes(timeframe) ||
      (startTime !== null && !Number.isSafeInteger(startTime)) ||
      (endTime !== null && !Number.isSafeInteger(endTime)) ||
      (startTime !== null &&
        endTime !== null &&
        endTime <= startTime)
    ) {
      return NextResponse.json(
        {
          success: false,
          message: 'Invalid backtest parameters.',
        },
        { status: 400 },
      );
    }

    const sql = getDatabase();

    // 2. 과거 데이터 조회
    const candleRows = await sql`
      SELECT
        c.candle_time,
        c.open,
        c.high,
        c.low,
        c.close,
        i.ema_20,
        i.ema_50,
        i.ema_200,
        i.rsi_14
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON i.instrument = c.instrument
        AND i.timeframe = c.timeframe
        AND i.candle_time = c.candle_time
      WHERE c.instrument = 'BTC-USDT'
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
        AND (${startTime}::bigint IS NULL OR c.candle_time >= ${startTime})
        AND (${endTime}::bigint IS NULL OR c.candle_time <= ${endTime})
      ORDER BY c.candle_time ASC
    `;

    const candles: Candle[] = candleRows.map((row) => ({
      candle_time: num(row.candle_time),
      open: num(row.open),
      high: num(row.high),
      low: num(row.low),
      close: num(row.close),
      ema_20: row.ema_20 === null ? null : num(row.ema_20),
      ema_50: row.ema_50 === null ? null : num(row.ema_50),
      ema_200: row.ema_200 === null ? null : num(row.ema_200),
      rsi_14: row.rsi_14 === null ? null : num(row.rsi_14),
    }));

    if (candles.length < 250) {
      return NextResponse.json(
        {
          success: false,
          message: `Not enough candles. Found ${candles.length}.`,
        },
        { status: 400 },
      );
    }

    for (let i = 0; i < candles.length; i++) {
      if (!validCandle(candles[i])) {
        throw new Error(`Invalid candle at index ${i}.`);
      }

      if (
        i > 0 &&
        candles[i].candle_time <= candles[i - 1].candle_time
      ) {
        throw new Error('Candle timestamps are not increasing.');
      }
    }

    const actualStartTime = candles[0].candle_time;
    const actualEndTime = candles[candles.length - 1].candle_time;

    const parentTimeframeMs =
      timeframe === '4H'
        ? 4 * ONE_HOUR_MS
        : timeframe === '1D'
          ? 24 * ONE_HOUR_MS
          : ONE_HOUR_MS;

    const hourlyByTime = new Map<number, Candle>();
    let hourlyCandlesLoaded = 0;

    // 4H·1D 백테스트는 청산 순서 확인을 위해 1H 원시 봉을 함께 조회한다.
    if (timeframe !== '1H') {
      const hourlyRows = await sql`
        SELECT candle_time, open, high, low, close
        FROM market_candles
        WHERE instrument = 'BTC-USDT'
          AND timeframe = '1H'
          AND confirmed = TRUE
          AND candle_time >= ${actualStartTime}
          AND candle_time < ${actualEndTime + parentTimeframeMs}
        ORDER BY candle_time ASC
      `;

      for (const row of hourlyRows) {
        const hourlyCandle: Candle = {
          candle_time: num(row.candle_time),
          open: num(row.open),
          high: num(row.high),
          low: num(row.low),
          close: num(row.close),
          ema_20: null,
          ema_50: null,
          ema_200: null,
          rsi_14: null,
        };

        if (!validCandle(hourlyCandle)) {
          throw new Error(
            `Invalid 1H candle used for intrabar verification at ${hourlyCandle.candle_time}.`,
          );
        }

        hourlyByTime.set(hourlyCandle.candle_time, hourlyCandle);
      }

      hourlyCandlesLoaded = hourlyByTime.size;
    }

    let intrabarAmbiguitiesChecked = 0;
    let lowerTimeframeResolved = 0;
    let unresolvedConservative = 0;

    // 3. 전략 등록
    const strategyRows = await sql`
      INSERT INTO trading_strategies (
        strategy_name,
        strategy_version,
        description,
        strategy_type,
        parameters,
        entry_rules,
        exit_rules
      )
      VALUES (
        'EMA Trend + RSI Baseline',
        '1.2',
        'Version 1.2 verifies ambiguous 4H/1D stop-target candles with confirmed 1H candles; unresolved cases use conservative stop-first execution.',
        'RULE_BASED',
        ${JSON.stringify({
          initialCapital,
          feeRate,
          slippageRate,
          stopLossPct,
          takeProfitPct,
          timeframe,
          positionSizing: '100_PERCENT_EQUITY',
          execution: 'NEXT_CANDLE_OPEN',
          repeatedSignalEntry: false,
          intrabarVerification: timeframe === '1H'
            ? 'NATIVE_TIMEFRAME_STOP_FIRST'
            : 'CONFIRMED_1H_SEQUENCE',
          unresolvedIntrabarPolicy: 'STOP_FIRST',
        })}::jsonb,
        ${JSON.stringify([
          'New LONG signal transition: EMA20 > EMA50 > EMA200 and RSI > 50',
          'New SHORT signal transition: EMA20 < EMA50 < EMA200 and RSI < 50',
          'Do not re-enter while the same signal remains active',
        ])}::jsonb,
        ${JSON.stringify([
          'Stop loss',
          'Take profit',
          'New opposite signal',
          'End of backtest',
          'For ambiguous 4H/1D candles, verify first touch with confirmed 1H candles',
          'If 1H sequence is incomplete or ambiguous, use stop-first',
        ])}::jsonb
      )
      ON CONFLICT (strategy_name, strategy_version)
      DO UPDATE SET updated_at = NOW()
      RETURNING id
    `;

    const strategyId = num(strategyRows[0].id);

    // 4. 백테스트 실행 기록
    const runRows = await sql`
      INSERT INTO backtest_runs (
        strategy_id,
        instrument,
        timeframe,
        start_time,
        end_time,
        initial_capital,
        status
      )
      VALUES (
        ${strategyId},
        'BTC-USDT',
        ${timeframe},
        ${actualStartTime},
        ${actualEndTime},
        ${initialCapital},
        'RUNNING'
      )
      RETURNING id
    `;

    runId = num(runRows[0].id);

    // 5. 백테스트 상태
    let capital = initialCapital;

    let position: Position | null = null;

    const trades: Trade[] = [];

    let totalFees = 0;
    let totalSlippage = 0;

    let equityPeak = initialCapital;
    let maxDrawdown = 0;

    function updateDrawdown(equity: number) {
      equityPeak = Math.max(equityPeak, equity);

      if (equityPeak > 0) {
        const drawdown =
          ((equityPeak - equity) / equityPeak) * 100;

        maxDrawdown = Math.max(maxDrawdown, drawdown);
      }
    }

    // 6. 봉 순차 처리
    for (let i = 1; i < candles.length; i++) {
      const candle = candles[i];
      const previous = candles[i - 1];

      // 직전 봉의 신호
      const signal = getSignal(previous);

      // 그보다 한 봉 전의 신호
      const signalBefore =
        i >= 2 ? getSignal(candles[i - 2]) : null;

      // 신호가 새롭게 발생했는지 확인
      const isNewSignal =
        signal !== null && signal !== signalBefore;

      const hadPosition = position !== null;
      let closedByOppositeSignal = false;

      // 7. 기존 포지션 관리
      if (position !== null) {
        let rawExitPrice: number | null = null;
        let exitReason = '';

        if (position.side === 'LONG') {
          if (candle.open <= position.stopPrice) {
            rawExitPrice = candle.open;
            exitReason = 'STOP_LOSS_GAP';
          } else if (candle.open >= position.targetPrice) {
            rawExitPrice = candle.open;
            exitReason = 'TAKE_PROFIT_GAP';
          } else if (isNewSignal && signal === 'SHORT') {
            rawExitPrice = candle.open;
            exitReason = 'OPPOSITE_SIGNAL';
            closedByOppositeSignal = true;
          } else if (
            candle.low <= position.stopPrice &&
            candle.high >= position.targetPrice
          ) {
            intrabarAmbiguitiesChecked++;

            const intrabarExit = resolveAmbiguousExitWithHourlyData(
              position,
              candle,
              hourlyByTime,
              parentTimeframeMs,
            );

            rawExitPrice = intrabarExit.rawExitPrice;
            exitReason = intrabarExit.reason;

            if (intrabarExit.resolved) {
              lowerTimeframeResolved++;
            } else {
              unresolvedConservative++;
            }
          } else if (candle.low <= position.stopPrice) {
            rawExitPrice = position.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.high >= position.targetPrice) {
            rawExitPrice = position.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        } else {
          if (candle.open >= position.stopPrice) {
            rawExitPrice = candle.open;
            exitReason = 'STOP_LOSS_GAP';
          } else if (candle.open <= position.targetPrice) {
            rawExitPrice = candle.open;
            exitReason = 'TAKE_PROFIT_GAP';
          } else if (isNewSignal && signal === 'LONG') {
            rawExitPrice = candle.open;
            exitReason = 'OPPOSITE_SIGNAL';
            closedByOppositeSignal = true;
          } else if (
            candle.high >= position.stopPrice &&
            candle.low <= position.targetPrice
          ) {
            intrabarAmbiguitiesChecked++;

            const intrabarExit = resolveAmbiguousExitWithHourlyData(
              position,
              candle,
              hourlyByTime,
              parentTimeframeMs,
            );

            rawExitPrice = intrabarExit.rawExitPrice;
            exitReason = intrabarExit.reason;

            if (intrabarExit.resolved) {
              lowerTimeframeResolved++;
            } else {
              unresolvedConservative++;
            }
          } else if (candle.high >= position.stopPrice) {
            rawExitPrice = position.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.low <= position.targetPrice) {
            rawExitPrice = position.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        }

        if (rawExitPrice !== null) {
          const result = closePosition(
            position,
            candle,
            rawExitPrice,
            exitReason,
            feeRate,
            slippageRate,
            trades.length + 1,
          );

          trades.push(result.trade);

          capital += result.trade.netPnl;
          totalFees += result.exitFee;
          totalSlippage += result.exitSlippage;

          position = null;
        }
      }

      // 8. 신규 신호가 발생했을 때만 진입
      // 손절/익절로 종료된 동일 방향 신호에는 재진입하지 않음
      if (
        position === null &&
        isNewSignal &&
        signal !== null &&
        (!hadPosition || closedByOppositeSignal) &&
        capital > 0
      ) {
        const newPosition = createPosition(
          candle,
          signal,
          capital,
          feeRate,
          slippageRate,
          stopLossPct,
          takeProfitPct,
        );

        if (newPosition !== null) {
          position = newPosition;

          totalFees += newPosition.entryFee;
          totalSlippage += newPosition.entrySlippage;
        }
      }

      // 9. 신규 진입한 봉의 손절/익절 확인
      const openedPosition = position;

      if (
        openedPosition !== null &&
        openedPosition.entryTime === candle.candle_time
      ) {
        let rawExitPrice: number | null = null;
        let exitReason = '';

        if (openedPosition.side === 'LONG') {
          if (
            candle.low <= openedPosition.stopPrice &&
            candle.high >= openedPosition.targetPrice
          ) {
            intrabarAmbiguitiesChecked++;

            const intrabarExit = resolveAmbiguousExitWithHourlyData(
              openedPosition,
              candle,
              hourlyByTime,
              parentTimeframeMs,
            );

            rawExitPrice = intrabarExit.rawExitPrice;
            exitReason = intrabarExit.reason;

            if (intrabarExit.resolved) {
              lowerTimeframeResolved++;
            } else {
              unresolvedConservative++;
            }
          } else if (candle.low <= openedPosition.stopPrice) {
            rawExitPrice = openedPosition.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.high >= openedPosition.targetPrice) {
            rawExitPrice = openedPosition.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        } else {
          if (
            candle.high >= openedPosition.stopPrice &&
            candle.low <= openedPosition.targetPrice
          ) {
            intrabarAmbiguitiesChecked++;

            const intrabarExit = resolveAmbiguousExitWithHourlyData(
              openedPosition,
              candle,
              hourlyByTime,
              parentTimeframeMs,
            );

            rawExitPrice = intrabarExit.rawExitPrice;
            exitReason = intrabarExit.reason;

            if (intrabarExit.resolved) {
              lowerTimeframeResolved++;
            } else {
              unresolvedConservative++;
            }
          } else if (candle.high >= openedPosition.stopPrice) {
            rawExitPrice = openedPosition.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.low <= openedPosition.targetPrice) {
            rawExitPrice = openedPosition.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        }

        if (rawExitPrice !== null) {
          const result = closePosition(
            openedPosition,
            candle,
            rawExitPrice,
            exitReason,
            feeRate,
            slippageRate,
            trades.length + 1,
          );

          trades.push(result.trade);

          capital += result.trade.netPnl;
          totalFees += result.exitFee;
          totalSlippage += result.exitSlippage;

          position = null;
        }
      }

      // 10. 미실현 손익을 포함한 MDD 계산
      const activePosition = position;

      if (activePosition !== null) {
        const adversePrice =
          activePosition.side === 'LONG'
            ? candle.low
            : candle.high;

        const estimatedExitPrice =
          activePosition.side === 'LONG'
            ? adversePrice * (1 - slippageRate)
            : adversePrice * (1 + slippageRate);

        const unrealizedPnl =
          activePosition.side === 'LONG'
            ? (estimatedExitPrice - activePosition.entryPrice) *
              activePosition.quantity
            : (activePosition.entryPrice - estimatedExitPrice) *
              activePosition.quantity;

        const estimatedExitFee =
          estimatedExitPrice * activePosition.quantity * feeRate;

        const worstEquity =
          capital +
          unrealizedPnl -
          activePosition.entryFee -
          estimatedExitFee;

        updateDrawdown(worstEquity);

        const closePrice =
          activePosition.side === 'LONG'
            ? candle.close * (1 - slippageRate)
            : candle.close * (1 + slippageRate);

        const closePnl =
          activePosition.side === 'LONG'
            ? (closePrice - activePosition.entryPrice) *
              activePosition.quantity
            : (activePosition.entryPrice - closePrice) *
              activePosition.quantity;

        const closeFee =
          closePrice * activePosition.quantity * feeRate;

        updateDrawdown(
          capital +
            closePnl -
            activePosition.entryFee -
            closeFee,
        );
      } else {
        updateDrawdown(capital);
      }
    }

    // 11. 마지막 봉에서 남은 포지션 종료
    if (position !== null) {
      const lastCandle = candles[candles.length - 1];

      const result = closePosition(
        position,
        lastCandle,
        lastCandle.close,
        'END_OF_BACKTEST',
        feeRate,
        slippageRate,
        trades.length + 1,
      );

      trades.push(result.trade);

      capital += result.trade.netPnl;
      totalFees += result.exitFee;
      totalSlippage += result.exitSlippage;

      position = null;

      updateDrawdown(capital);
    }

    // 12. 최종 지표 계산
    const finalCapital = capital;

    const metrics = calculateMetrics(
      trades,
      initialCapital,
      finalCapital,
      maxDrawdown,
    );

    // 13. 거래 내역 저장
    for (const trade of trades) {
      await sql`
        INSERT INTO backtest_trades (
          run_id,
          trade_number,
          side,
          entry_time,
          exit_time,
          entry_price,
          exit_price,
          quantity,
          gross_pnl,
          net_pnl,
          pnl_pct,
          fees,
          slippage,
          entry_reason,
          exit_reason
        )
        VALUES (
          ${runId},
          ${trade.tradeNumber},
          ${trade.side},
          ${trade.entryTime},
          ${trade.exitTime},
          ${trade.entryPrice},
          ${trade.exitPrice},
          ${trade.quantity},
          ${trade.grossPnl},
          ${trade.netPnl},
          ${trade.pnlPct},
          ${trade.fees},
          ${trade.slippage},
          ${trade.entryReason},
          ${trade.exitReason}
        )
      `;
    }

    // 14. 백테스트 결과 저장
    await sql`
      UPDATE backtest_runs
      SET
        final_capital = ${finalCapital},
        total_return_pct = ${metrics.totalReturnPct},
        max_drawdown_pct = ${metrics.maxDrawdownPct},
        win_rate = ${metrics.winRate},
        profit_factor = ${metrics.profitFactor},
        total_trades = ${metrics.totalTrades},
        winning_trades = ${metrics.winningTrades},
        losing_trades = ${metrics.losingTrades},
        total_fees = ${totalFees},
        slippage_cost = ${totalSlippage},
        status = 'COMPLETED',
        completed_at = NOW()
      WHERE id = ${runId}
    `;

    return NextResponse.json({
      success: true,
      message: 'Backtest completed.',
      runId,
      strategyId,
      instrument: 'BTC-USDT',
      timeframe,
      candlesProcessed: candles.length,
      initialCapital,
      finalCapital,
      metrics,
      intrabarVerification: {
        sourceTimeframe: timeframe === '1H' ? null : '1H',
        hourlyCandlesLoaded,
        ambiguousCandlesChecked: intrabarAmbiguitiesChecked,
        resolvedByHourlySequence: lowerTimeframeResolved,
        unresolvedAndHandledStopFirst: unresolvedConservative,
      },
      costs: {
        totalFees,
        totalSlippage,
      },
      parameters: {
        feeRate,
        slippageRate,
        stopLossPct,
        takeProfitPct,
        repeatedSignalEntry: false,
        intrabarVerification:
          timeframe === '1H'
            ? 'NATIVE_TIMEFRAME_STOP_FIRST'
            : 'CONFIRMED_1H_SEQUENCE',
        unresolvedIntrabarPolicy: 'STOP_FIRST',
      },
    });
  } catch (error) {
    console.error(
      'Backtest failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );

    if (runId !== null) {
      try {
        const sql = getDatabase();

        await sql`
          UPDATE backtest_runs
          SET
            status = 'FAILED',
            error_message = 'Backtest execution failed.',
            completed_at = NOW()
          WHERE id = ${runId}
        `;
      } catch (updateError) {
        console.error(
          'Failed to update backtest status:',
          updateError,
        );
      }
    }

    return NextResponse.json(
      {
        success: false,
        message: 'Backtest execution failed.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error.',
      },
      { status: 500 },
    );
  }
}
