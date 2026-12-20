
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

type PositionState = {
  current: Position | null;
};

function num(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function validCandle(c: Candle): boolean {
  return (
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

function calculateMetrics(
  trades: Trade[],
  initialCapital: number,
  finalCapital: number,
  maxDrawdown: number,
) {
  const winners = trades.filter((t) => t.netPnl > 0);
  const losers = trades.filter((t) => t.netPnl < 0);

  const grossProfit = winners.reduce(
    (sum, t) => sum + t.netPnl,
    0,
  );

  const grossLoss = Math.abs(
    losers.reduce((sum, t) => sum + t.netPnl, 0),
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
      ema_20:
        row.ema_20 === null ? null : num(row.ema_20),
      ema_50:
        row.ema_50 === null ? null : num(row.ema_50),
      ema_200:
        row.ema_200 === null ? null : num(row.ema_200),
      rsi_14:
        row.rsi_14 === null ? null : num(row.rsi_14),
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
        '1.0',
        'EMA alignment and RSI confirmation baseline strategy.',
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

    const positionState: PositionState = {
      current: null,
    };

    const getPosition = (): Position | null => {
      return positionState.current;
    };

    const setPosition = (value: Position | null): void => {
      positionState.current = value;
    };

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

    // 6. 포지션 진입
    function enterPosition(candle: Candle, side: Side) {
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
        entryFee >= capital
      ) {
        return;
      }

      const newPosition: Position = {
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
            ? 'EMA_BULLISH_RSI'
            : 'EMA_BEARISH_RSI',
      };

      setPosition(newPosition);

      totalFees += entryFee;
      totalSlippage += entrySlippage;
    }

    // 7. 포지션 청산
    function closePosition(
      candle: Candle,
      rawExitPrice: number,
      reason: string,
    ) {
      const current = getPosition();

      if (current === null) return;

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

      const exitFee =
        exitPrice * current.quantity * feeRate;

      const tradeFees = current.entryFee + exitFee;

      const netPnl = grossPnl - tradeFees;

      const tradeSlippage =
        current.entrySlippage + exitSlippage;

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
        fees: tradeFees,
        slippage: tradeSlippage,
        entryReason: current.entryReason,
        exitReason: reason,
      });

      setPosition(null);
    }

    // 8. 과거 봉 순차 처리
    for (let i = 1; i < candles.length; i++) {
      const candle = candles[i];
      const previous = candles[i - 1];

      // 이전에 확정된 봉의 신호 사용
      const signal = getSignal(previous);

      const hadPosition = getPosition() !== null;
      let closedByOppositeSignal = false;

      // 기존 포지션 관리
      const current = getPosition();

      if (current !== null) {
        let exitPrice: number | null = null;
        let exitReason = '';

        if (current.side === 'LONG') {
          // 시가 갭 발생 시 실제 시가 우선
          if (candle.open <= current.stopPrice) {
            exitPrice = candle.open;
            exitReason = 'STOP_LOSS_GAP';
          } else if (candle.open >= current.targetPrice) {
            exitPrice = candle.open;
            exitReason = 'TAKE_PROFIT_GAP';
          } else if (signal === 'SHORT') {
            exitPrice = candle.open;
            exitReason = 'OPPOSITE_SIGNAL';
            closedByOppositeSignal = true;
          } else if (candle.low <= current.stopPrice) {
            exitPrice = current.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.high >= current.targetPrice) {
            exitPrice = current.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        } else {
          if (candle.open >= current.stopPrice) {
            exitPrice = candle.open;
            exitReason = 'STOP_LOSS_GAP';
          } else if (candle.open <= current.targetPrice) {
            exitPrice = candle.open;
            exitReason = 'TAKE_PROFIT_GAP';
          } else if (signal === 'LONG') {
            exitPrice = candle.open;
            exitReason = 'OPPOSITE_SIGNAL';
            closedByOppositeSignal = true;
          } else if (candle.high >= current.stopPrice) {
            exitPrice = current.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.low <= current.targetPrice) {
            exitPrice = current.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        }

        if (exitPrice !== null) {
          closePosition(candle, exitPrice, exitReason);
        }
      }

      // 기존 포지션이 없었거나 반대 신호로 청산된 경우 진입
      if (
        getPosition() === null &&
        signal !== null &&
        (!hadPosition || closedByOppositeSignal) &&
        capital > 0
      ) {
        enterPosition(candle, signal);
      }

      // 새로 진입한 포지션도 같은 봉의 고가/저가 확인
      const openedPosition = getPosition();

      if (
        openedPosition !== null &&
        openedPosition.entryTime === candle.candle_time
      ) {
        let exitPrice: number | null = null;
        let exitReason = '';

        if (openedPosition.side === 'LONG') {
          // 같은 봉에서 손절과 익절 모두 닿으면 손절 우선
          if (candle.low <= openedPosition.stopPrice) {
            exitPrice = openedPosition.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.high >= openedPosition.targetPrice) {
            exitPrice = openedPosition.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        } else {
          if (candle.high >= openedPosition.stopPrice) {
            exitPrice = openedPosition.stopPrice;
            exitReason = 'STOP_LOSS';
          } else if (candle.low <= openedPosition.targetPrice) {
            exitPrice = openedPosition.targetPrice;
            exitReason = 'TAKE_PROFIT';
          }
        }

        if (exitPrice !== null) {
          closePosition(candle, exitPrice, exitReason);
        }
      }

      // 미실현 손익을 반영한 보수적 MDD
      const activePosition = getPosition();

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
          estimatedExitPrice *
          activePosition.quantity *
          feeRate;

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

    // 9. 마지막 봉에서 포지션 종료
    const remainingPosition = getPosition();

    if (remainingPosition !== null) {
      const lastCandle = candles[candles.length - 1];

      closePosition(
        lastCandle,
        lastCandle.close,
        'END_OF_BACKTEST',
      );

      updateDrawdown(capital);
    }

    const finalCapital = capital;

    const metrics = calculateMetrics(
      trades,
      initialCapital,
      finalCapital,
      maxDrawdown,
    );

    // 10. 거래 내역 저장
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

    // 11. 최종 결과 저장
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
