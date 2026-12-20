
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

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
  atr_14: number | null;
};

type Position = {
  side: 'LONG' | 'SHORT';
  entryTime: number;
  entryPrice: number;
  quantity: number;
  entryFee: number;
  entrySlippage: number;
  stopPrice: number;
  targetPrice: number;
  entryReason: string;
};

function numberValue(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function validCandle(candle: Candle): boolean {
  return (
    candle.open > 0 &&
    candle.high >= candle.low &&
    candle.low <= candle.open &&
    candle.high >= candle.open &&
    candle.close >= candle.low &&
    candle.close <= candle.high
  );
}

function calculateMetrics(
  trades: Array<{ netPnl: number; grossPnl: number }>,
  initialCapital: number,
  finalCapital: number,
  equityCurve: number[],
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

  let peak = initialCapital;
  let maxDrawdown = 0;

  for (const equity of equityCurve) {
    peak = Math.max(peak, equity);

    if (peak > 0) {
      const drawdown = ((peak - equity) / peak) * 100;
      maxDrawdown = Math.max(maxDrawdown, drawdown);
    }
  }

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
    const secret = request.headers.get('x-history-import-secret');

    if (
      !process.env.HISTORY_IMPORT_SECRET ||
      secret !== process.env.HISTORY_IMPORT_SECRET
    ) {
      return NextResponse.json(
        { success: false, message: 'Unauthorized.' },
        { status: 401 },
      );
    }

    const body = await request.json();

    const initialCapital = numberValue(body.initialCapital ?? 10000);
    const feeRate = numberValue(body.feeRate ?? 0.0005);
    const slippageRate = numberValue(body.slippageRate ?? 0.0005);
    const stopLossPct = numberValue(body.stopLossPct ?? 0.02);
    const takeProfitPct = numberValue(body.takeProfitPct ?? 0.04);
    const timeframe = body.timeframe ?? '1H';
    const startTime = body.startTime
      ? numberValue(body.startTime)
      : null;
    const endTime = body.endTime
      ? numberValue(body.endTime)
      : null;

    if (
      initialCapital <= 0 ||
      feeRate < 0 ||
      slippageRate < 0 ||
      stopLossPct <= 0 ||
      takeProfitPct <= 0 ||
      !['1H', '4H', '1D'].includes(timeframe)
    ) {
      return NextResponse.json(
        { success: false, message: 'Invalid backtest parameters.' },
        { status: 400 },
      );
    }

    const sql = getDatabase();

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
        '1.0',
        'EMA trend alignment with RSI confirmation. Long and short baseline strategy.',
        'RULE_BASED',
        ${JSON.stringify({
          initialCapital,
          feeRate,
          slippageRate,
          stopLossPct,
          takeProfitPct,
          timeframe,
        })}::jsonb,
        ${JSON.stringify([
          'EMA20 > EMA50 > EMA200 and RSI > 50: LONG',
          'EMA20 < EMA50 < EMA200 and RSI < 50: SHORT',
        ])}::jsonb,
        ${JSON.stringify([
          'Stop loss',
          'Take profit',
          'Opposite signal',
        ])}::jsonb
      )
      ON CONFLICT (strategy_name, strategy_version)
      DO UPDATE SET updated_at = NOW()
      RETURNING id
    `;

    const strategyId = numberValue(strategyRows[0].id);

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
        ${startTime ?? 0},
        ${endTime ?? 9999999999999},
        ${initialCapital},
        'RUNNING'
      )
      RETURNING id
    `;

    runId = numberValue(runRows[0].id);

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
        i.rsi_14,
        i.atr_14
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
      candle_time: numberValue(row.candle_time),
      open: numberValue(row.open),
      high: numberValue(row.high),
      low: numberValue(row.low),
      close: numberValue(row.close),
      ema_20: row.ema_20 === null ? null : numberValue(row.ema_20),
      ema_50: row.ema_50 === null ? null : numberValue(row.ema_50),
      ema_200: row.ema_200 === null ? null : numberValue(row.ema_200),
      rsi_14: row.rsi_14 === null ? null : numberValue(row.rsi_14),
      atr_14: row.atr_14 === null ? null : numberValue(row.atr_14),
    }));

    if (candles.length < 250) {
      throw new Error(
        `Not enough candles for backtesting. Found ${candles.length}.`,
      );
    }

    let capital = initialCapital;
    let position: Position | null = null;
    let totalFees = 0;
    let totalSlippage = 0;

    const trades: Array<{
      tradeNumber: number;
      side: 'LONG' | 'SHORT';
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
    }> = [];

    const equityCurve: number[] = [initialCapital];

    function closePosition(
      candle: Candle,
      rawExitPrice: number,
      reason: string,
    ) {
      if (!position) return;

      const current = position;

      const exitPrice =
        current.side === 'LONG'
          ? rawExitPrice * (1 - slippageRate)
          : rawExitPrice * (1 + slippageRate);

      const exitSlippage =
        Math.abs(exitPrice - rawExitPrice) * current.quantity;

      const grossPnl =
        current.side === 'LONG'
          ? (exitPrice - current.entryPrice) * current.quantity
          : (current.entryPrice - exitPrice) * current.quantity;

      const exitFee = exitPrice * current.quantity * feeRate;
      const totalTradeFees = current.entryFee + exitFee;

      const netPnl = grossPnl - totalTradeFees;
      const tradeSlippage = current.entrySlippage + exitSlippage;

      capital += netPnl;

      totalFees += exitFee;
      totalSlippage += exitSlippage;

      trades.push({
        tradeNumber: trades.length + 1,
        side: current.side,
        entryTime: current.entryTime,
        exitTime: candle.candle_time,
        entryPrice: current.entryPrice,
        exitPrice,
        quantity: current.quantity,
        grossPnl,
        netPnl,
        pnlPct: (netPnl / initialCapital) * 100,
        fees: totalTradeFees,
        slippage: tradeSlippage,
        entryReason: current.entryReason,
        exitReason: reason,
      });

      position = null;
    }

    for (let index = 1; index < candles.length; index++) {
      const candle = candles[index];
      const previous = candles[index - 1];

      if (!validCandle(candle)) continue;

      if (
        candle.ema_20 === null ||
        candle.ema_50 === null ||
        candle.ema_200 === null ||
        candle.rsi_14 === null
      ) {
        continue;
      }

      const longSignal =
        candle.ema_20 > candle.ema_50 &&
        candle.ema_50 > candle.ema_200 &&
        candle.rsi_14 > 50;

      const shortSignal =
        candle.ema_20 < candle.ema_50 &&
        candle.ema_50 < candle.ema_200 &&
        candle.rsi_14 < 50;

      if (position) {
        let exitPrice: number | null = null;
        let exitReason = '';

        if (position.side === 'LONG') {
          if (candle.open <= position.stopPrice) {
            exitPrice = candle.open;
            exitReason = 'STOP_LOSS_GAP';
          } else if (candle.open >= position.targetPrice) {
            exitPrice = candle.open;
            exitReason = 'TAKE_PROFIT_GAP';
          } else if (candle.low <= position.stopPrice) {
            exitPrice = position.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.high >= position.targetPrice) {
            exitPrice = position.targetPrice;
            exitReason = 'TAKE_PROFIT';
          } else if (shortSignal) {
            exitPrice = candle.close;
            exitReason = 'OPPOSITE_SIGNAL';
          }
        } else {
          if (candle.open >= position.stopPrice) {
            exitPrice = candle.open;
            exitReason = 'STOP_LOSS_GAP';
          } else if (candle.open <= position.targetPrice) {
            exitPrice = candle.open;
            exitReason = 'TAKE_PROFIT_GAP';
          } else if (candle.high >= position.stopPrice) {
            exitPrice = position.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.low <= position.targetPrice) {
            exitPrice = position.targetPrice;
            exitReason = 'TAKE_PROFIT';
          } else if (longSignal) {
            exitPrice = candle.close;
            exitReason = 'OPPOSITE_SIGNAL';
          }
        }

        if (exitPrice !== null) {
          closePosition(candle, exitPrice, exitReason);
        }
      }

      if (!position && capital > 0) {
        const side = longSignal
          ? 'LONG'
          : shortSignal
            ? 'SHORT'
            : null;

        if (side) {
          const rawEntryPrice = candle.close;

          const entryPrice =
            side === 'LONG'
              ? rawEntryPrice * (1 + slippageRate)
              : rawEntryPrice * (1 - slippageRate);

          const riskCapital = capital;
          const quantity = riskCapital / entryPrice;

          const entryFee = entryPrice * quantity * feeRate;
          const entrySlippage =
            Math.abs(entryPrice - rawEntryPrice) * quantity;

          if (entryFee < capital) {
            position = {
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
              entryReason: side === 'LONG'
                ? 'EMA_BULLISH_RSI'
                : 'EMA_BEARISH_RSI',
            };

            totalFees += entryFee;
            totalSlippage += entrySlippage;
          }
        }
      }

      equityCurve.push(capital);
    }

    if (position) {
      const lastCandle = candles[candles.length - 1];
      closePosition(lastCandle, lastCandle.close, 'END_OF_BACKTEST');
    }

    const finalCapital = capital;

    const metrics = calculateMetrics(
      trades,
      initialCapital,
      finalCapital,
      equityCurve,
    );

    const insertBatchSize = 100;

    for (
      let start = 0;
      start < trades.length;
      start += insertBatchSize
    ) {
      const batch = trades.slice(start, start + insertBatchSize);

      for (const trade of batch) {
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
    }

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
      costs: {
        totalFees,
        totalSlippage,
      },
      parameters: {
        feeRate,
        slippageRate,
        stopLossPct,
        takeProfitPct,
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
        console.error('Failed to update backtest status:', updateError);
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
