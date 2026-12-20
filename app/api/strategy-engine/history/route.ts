
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function getText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function getNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function getInteger(value: unknown): number | null {
  const number = getNumber(value);

  return number !== null && Number.isInteger(number)
    ? number
    : null;
}

export async function POST(request: NextRequest) {
  try {
    const body: unknown = await request.json();

    if (!isRecord(body)) {
      return NextResponse.json(
        { success: false, message: '잘못된 요청 형식입니다.' },
        { status: 400 }
      );
    }

    const strategy = body.strategy;
    const result = body.result;

    if (!isRecord(strategy) || !isRecord(result)) {
      return NextResponse.json(
        {
          success: false,
          message: '전략 정보 또는 백테스트 결과가 없습니다.'
        },
        { status: 400 }
      );
    }

    const strategyName = getText(strategy.name);
    const instrument = getText(strategy.instrument);
    const timeframe = getText(strategy.timeframe);
    const strategyType = getText(strategy.strategyType);
    const direction = getText(strategy.direction);

    if (
      !strategyName ||
      !instrument ||
      !timeframe ||
      !strategyType ||
      !direction
    ) {
      return NextResponse.json(
        {
          success: false,
          message: '전략의 필수 정보가 누락되었습니다.'
        },
        { status: 400 }
      );
    }

    const initialCapital = getNumber(result.initialCapital);
    const finalCapital = getNumber(result.finalCapital);
    const totalTrades = getInteger(result.totalTrades);

    if (
      initialCapital === null ||
      finalCapital === null ||
      totalTrades === null ||
      initialCapital <= 0 ||
      totalTrades < 0
    ) {
      return NextResponse.json(
        {
          success: false,
          message: '백테스트 결과의 자산 또는 거래 횟수가 올바르지 않습니다.'
        },
        { status: 400 }
      );
    }

    const strategyVersion = getInteger(strategy.strategyVersion) ?? 1;

    const totalReturnPct = getNumber(result.totalReturnPct);
    const maxDrawdownPct = getNumber(result.maxDrawdownPct);
    const winRate = getNumber(result.winRate);
    const profitFactor = getNumber(result.profitFactor);
    const winningTrades = getInteger(result.winningTrades);
    const losingTrades = getInteger(result.losingTrades);
    const totalFees = getNumber(result.totalFees);
    const totalSlippageCost = getNumber(result.totalSlippageCost);

    const sql = getDatabase();

    const inserted = await sql`
      INSERT INTO strategy_backtest_history (
        strategy_name,
        strategy_version,
        instrument,
        timeframe,
        strategy_type,
        direction,
        initial_capital,
        final_capital,
        total_return_pct,
        max_drawdown_pct,
        win_rate,
        profit_factor,
        total_trades,
        winning_trades,
        losing_trades,
        total_fees,
        total_slippage_cost,
        strategy_spec,
        backtest_result
      )
      VALUES (
        ${strategyName},
        ${strategyVersion},
        ${instrument},
        ${timeframe},
        ${strategyType},
        ${direction},
        ${initialCapital},
        ${finalCapital},
        ${totalReturnPct},
        ${maxDrawdownPct},
        ${winRate},
        ${profitFactor},
        ${totalTrades},
        ${winningTrades},
        ${losingTrades},
        ${totalFees},
        ${totalSlippageCost},
        ${JSON.stringify(strategy)}::jsonb,
        ${JSON.stringify(result)}::jsonb
      )
      RETURNING id, strategy_name, created_at
    `;

    return NextResponse.json({
      success: true,
      message: '백테스트 결과가 데이터베이스에 저장되었습니다.',
      saved: inserted[0]
    });
  } catch (error) {
    console.error('Strategy history save error:', error);

    return NextResponse.json(
      {
        success: false,
        message: '백테스트 기록 저장 중 오류가 발생했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error'
      },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const requestedLimit = Number(searchParams.get('limit') ?? 100);

    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 500)
      : 100;

    const sql = getDatabase();

    const rows = await sql`
      SELECT
        id,
        strategy_name,
        strategy_version,
        instrument,
        timeframe,
        strategy_type,
        direction,
        initial_capital,
        final_capital,
        total_return_pct,
        max_drawdown_pct,
        win_rate,
        profit_factor,
        total_trades,
        winning_trades,
        losing_trades,
        total_fees,
        total_slippage_cost,
        created_at
      FROM strategy_backtest_history
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}
    `;

    return NextResponse.json({
      success: true,
      count: rows.length,
      data: rows
    });
  } catch (error) {
    console.error('Strategy history fetch error:', error);

    return NextResponse.json(
      {
        success: false,
        message: '백테스트 기록을 불러오지 못했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error'
      },
      { status: 500 }
    );
  }
}
