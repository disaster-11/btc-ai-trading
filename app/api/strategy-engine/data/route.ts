
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  parseStrategyCandleRow,
  validateStrategyCandleSequence,
  type StrategyCandleSnapshot,
} from '../../../../lib/strategy-market-data';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Timeframe = '1H' | '4H' | '1D';

interface DatabaseRow extends Record<string, unknown> {
  candle_time: number | string;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume: number | string;
  confirmed: boolean;
  ema_20: number | string | null;
  ema_50: number | string | null;
  ema_200: number | string | null;
  rsi_14: number | string | null;
  macd: number | string | null;
  macd_signal: number | string | null;
  macd_histogram: number | string | null;
  atr_14: number | string | null;
  volume_sma_20: number | string | null;
  return_1: number | string | null;
  return_3: number | string | null;
  return_6: number | string | null;
  return_24: number | string | null;
  trend_regime: string | null;
  volatility_regime: string | null;
  confidence: number | string | null;
}

interface RegimeSnapshot {
  trendRegime: string | null;
  volatilityRegime: string | null;
  confidence: number | null;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const result = Number(value);

  return Number.isFinite(result) ? result : null;
}

function isTimeframe(value: string): value is Timeframe {
  return ['1H', '4H', '1D'].includes(value);
}

function isValidRegime(value: string | null): boolean {
  return (
    value === null ||
    ['UPTREND', 'DOWNTREND', 'SIDEWAYS', 'NORMAL', 'HIGH'].includes(value)
  );
}

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;

    const instrument =
      searchParams.get('instrument') ?? 'BTC-USDT';

    const timeframeValue =
      searchParams.get('timeframe') ?? '1H';

    const limit = Number(searchParams.get('limit') ?? 1000);
    const offset = Number(searchParams.get('offset') ?? 0);

    if (instrument !== 'BTC-USDT') {
      return NextResponse.json(
        {
          success: false,
          message: '현재 지원하는 종목은 BTC-USDT입니다.',
        },
        { status: 400 }
      );
    }

    if (!isTimeframe(timeframeValue)) {
      return NextResponse.json(
        {
          success: false,
          message: '지원하지 않는 시간봉입니다.',
        },
        { status: 400 }
      );
    }

    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 5000 ||
      !Number.isInteger(offset) ||
      offset < 0
    ) {
      return NextResponse.json(
        {
          success: false,
          message: '데이터 조회 범위가 올바르지 않습니다.',
        },
        { status: 400 }
      );
    }

    const timeframe: Timeframe = timeframeValue;
    const sql = getDatabase();

    // 전체 조회 가능 데이터 수 확인
    const countResult = (await sql`
      SELECT COUNT(*) AS total
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time
      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
    `) as Array<{ total: number | string }>;

    const totalRecords = Number(countResult[0]?.total ?? 0);

    if (!Number.isSafeInteger(totalRecords) || totalRecords < 0) {
      throw new Error('전체 데이터 개수를 확인할 수 없습니다.');
    }

    // 실제 캔들 + 기술지표 + 시장 국면 조회
    const rows = (await sql`
      SELECT
        c.candle_time,
        c.open,
        c.high,
        c.low,
        c.close,
        c.volume,
        c.confirmed,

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
        i.return_24,

        r.trend_regime,
        r.volatility_regime,
        r.confidence

      FROM market_candles c

      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time

      LEFT JOIN market_regimes r
        ON c.instrument = r.instrument
        AND c.timeframe = r.timeframe
        AND c.candle_time = r.candle_time

      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE

      ORDER BY c.candle_time ASC

      LIMIT ${limit}
      OFFSET ${offset}
    `) as DatabaseRow[];

    if (rows.length === 0) {
      return NextResponse.json(
        {
          success: false,
          message: '조회할 데이터가 없습니다.',
          instrument,
          timeframe,
          pagination: {
            totalRecords,
            limit,
            offset,
            returned: 0,
            hasMore: false,
            completed: offset >= totalRecords,
          },
        },
        { status: 404 }
      );
    }

    const candles: StrategyCandleSnapshot[] = [];
    const regimes: RegimeSnapshot[] = [];
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];

      const parsed = parseStrategyCandleRow(row);

      if (!parsed) {
        errors.push(`${i}번째 캔들 데이터 변환 실패`);
        continue;
      }

      candles.push(parsed);

      regimes.push({
        trendRegime: row.trend_regime
          ? String(row.trend_regime)
          : null,

        volatilityRegime: row.volatility_regime
          ? String(row.volatility_regime)
          : null,

        confidence: toNumber(row.confidence),
      });
    }

    if (candles.length === 0) {
      return NextResponse.json(
        {
          success: false,
          message: '유효한 캔들 데이터가 없습니다.',
          errors,
        },
        { status: 422 }
      );
    }

    const sequenceCheck =
      validateStrategyCandleSequence(candles);

    let invalidRegimeCount = 0;

    for (const regime of regimes) {
      if (
        !isValidRegime(regime.trendRegime) ||
        !isValidRegime(regime.volatilityRegime)
      ) {
        invalidRegimeCount++;
      }
    }

    // 실제 전체 데이터 수를 기준으로 다음 페이지 판단
    const nextOffset = offset + rows.length;
    const hasMore = nextOffset < totalRecords;

    return NextResponse.json({
      success: true,

      instrument,
      timeframe,

      pagination: {
        totalRecords,
        limit,
        offset,
        returned: candles.length,
        hasMore,
        nextOffset: hasMore ? nextOffset : null,
        completed: !hasMore,
      },

      dataQuality: {
        requestedRows: rows.length,
        validCandles: candles.length,
        invalidCandles: rows.length - candles.length,
        invalidRegimes: invalidRegimeCount,
        conversionErrors: errors,
        sequenceCheck,
      },

      candles,
      regimes,

      message:
        '실제 시장 데이터 조회 및 변환이 완료되었습니다.',

      warning:
        '이 데이터는 전략 연구 및 백테스트용입니다. 실거래에 바로 사용하면 안 됩니다.',
    });
  } catch (error) {
    console.error(
      'Strategy engine data loading failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );

    return NextResponse.json(
      {
        success: false,
        message: '전략 엔진 데이터 조회 중 오류가 발생했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
