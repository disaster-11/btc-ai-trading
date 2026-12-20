
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const INSTRUMENT = 'BTC-USDT';
const TIMEFRAMES = ['1H', '4H', '1D'] as const;
const DEFAULT_BATCH_SIZE = 5000;
const MAX_BATCH_SIZE = 5000;
const VOLATILITY_WINDOW = 100;

interface MarketRow {
  candle_time: string;
  close: string;
  ema_20: string | null;
  ema_50: string | null;
  ema_200: string | null;
  rsi_14: string | null;
  macd: string | null;
  macd_signal: string | null;
  atr_14: string | null;
}

interface RegimeRecord {
  instrument: string;
  timeframe: string;
  candle_time: string;
  trend_regime: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
  volatility_regime: 'NORMAL' | 'HIGH';
  confidence: number;
  reasons: string[];
}

function numberOrNull(value: string | null): number | null {
  if (value === null) return null;

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function percentile(values: number[], percentage: number): number | null {
  if (values.length === 0) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil(percentage * sorted.length) - 1;

  return sorted[Math.max(0, index)];
}

function classifyRegimes(rows: MarketRow[], timeframe: string): RegimeRecord[] {
  const records: RegimeRecord[] = [];
  const atrPercentages: (number | null)[] = [];

  for (let i = 0; i < rows.length; i++) {
    const close = Number(rows[i].close);
    const atr = numberOrNull(rows[i].atr_14);

    if (close > 0 && atr !== null && atr >= 0) {
      atrPercentages.push((atr / close) * 100);
    } else {
      atrPercentages.push(null);
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];

    const close = Number(row.close);
    const ema20 = numberOrNull(row.ema_20);
    const ema50 = numberOrNull(row.ema_50);
    const ema200 = numberOrNull(row.ema_200);
    const rsi = numberOrNull(row.rsi_14);
    const macd = numberOrNull(row.macd);
    const macdSignal = numberOrNull(row.macd_signal);
    const atr = numberOrNull(row.atr_14);

    if (
      !Number.isFinite(close) ||
      close <= 0 ||
      ema20 === null ||
      ema50 === null ||
      ema200 === null
    ) {
      continue;
    }

    const reasons: string[] = [];

    const emaSpread20_50 = ((ema20 - ema50) / close) * 100;
    const emaSpread50_200 = ((ema50 - ema200) / close) * 100;

    const bullishAlignment = ema20 > ema50 && ema50 > ema200;
    const bearishAlignment = ema20 < ema50 && ema50 < ema200;

    const priceAboveAll = close > ema20 && close > ema50 && close > ema200;
    const priceBelowAll = close < ema20 && close < ema50 && close < ema200;

    let trendRegime: RegimeRecord['trend_regime'] = 'SIDEWAYS';
    let confidence = 50;

    if (
      bullishAlignment &&
      priceAboveAll &&
      emaSpread20_50 > 0.05 &&
      emaSpread50_200 > 0.1
    ) {
      trendRegime = 'UPTREND';
      confidence = 65;
      reasons.push('EMA20 > EMA50 > EMA200');
      reasons.push('가격이 모든 EMA 위에 위치');
    } else if (
      bearishAlignment &&
      priceBelowAll &&
      emaSpread20_50 < -0.05 &&
      emaSpread50_200 < -0.1
    ) {
      trendRegime = 'DOWNTREND';
      confidence = 65;
      reasons.push('EMA20 < EMA50 < EMA200');
      reasons.push('가격이 모든 EMA 아래에 위치');
    } else {
      trendRegime = 'SIDEWAYS';
      confidence = 55;
      reasons.push('명확한 상승 또는 하락 정렬이 확인되지 않음');
    }

    if (trendRegime === 'UPTREND') {
      if (rsi !== null && rsi >= 50 && rsi <= 75) {
        confidence += 10;
        reasons.push('RSI가 상승 추세 구간에 위치');
      }

      if (macd !== null && macdSignal !== null && macd > macdSignal) {
        confidence += 10;
        reasons.push('MACD가 Signal 위에 위치');
      }

      if (close > ema20) {
        confidence += 5;
        reasons.push('종가가 EMA20 위에 위치');
      }
    }

    if (trendRegime === 'DOWNTREND') {
      if (rsi !== null && rsi >= 25 && rsi <= 50) {
        confidence += 10;
        reasons.push('RSI가 하락 추세 구간에 위치');
      }

      if (macd !== null && macdSignal !== null && macd < macdSignal) {
        confidence += 10;
        reasons.push('MACD가 Signal 아래에 위치');
      }

      if (close < ema20) {
        confidence += 5;
        reasons.push('종가가 EMA20 아래에 위치');
      }
    }

    if (trendRegime === 'SIDEWAYS') {
      if (
        Math.abs(emaSpread20_50) < 0.3 &&
        Math.abs(emaSpread50_200) < 0.8
      ) {
        confidence += 15;
        reasons.push('EMA 간격이 좁음');
      }

      if (rsi !== null && rsi >= 40 && rsi <= 60) {
        confidence += 10;
        reasons.push('RSI가 중립 구간에 위치');
      }
    }

    confidence = clamp(confidence, 0, 100);

    const currentAtrPercentage = atrPercentages[i];

    const historicalValues: number[] = [];

    const windowStart = Math.max(0, i - VOLATILITY_WINDOW);

    for (let j = windowStart; j < i; j++) {
      const value = atrPercentages[j];

      if (value !== null) {
        historicalValues.push(value);
      }
    }

    const highVolatilityThreshold = percentile(
      historicalValues,
      0.75
    );

    let volatilityRegime: RegimeRecord['volatility_regime'] = 'NORMAL';

    if (
      currentAtrPercentage !== null &&
      highVolatilityThreshold !== null &&
      historicalValues.length >= 20 &&
      currentAtrPercentage > highVolatilityThreshold
    ) {
      volatilityRegime = 'HIGH';
      reasons.push('최근 과거 구간 대비 ATR 비율이 상위 25%');
    } else {
      reasons.push('최근 과거 구간 대비 일반적인 변동성');
    }

    records.push({
      instrument: INSTRUMENT,
      timeframe,
      candle_time: row.candle_time,
      trend_regime: trendRegime,
      volatility_regime: volatilityRegime,
      confidence: Number(confidence.toFixed(2)),
      reasons,
    });
  }

  return records;
}

export async function POST(request: NextRequest) {
  try {
    const secret = process.env.HISTORY_IMPORT_SECRET;

    if (!secret) {
      return NextResponse.json(
        {
          success: false,
          message: 'Regime calculation secret is not configured.',
        },
        { status: 500 }
      );
    }

    const body = await request.json();

    if (
      typeof body.secret !== 'string' ||
      body.secret.length === 0 ||
      body.secret !== secret
    ) {
      return NextResponse.json(
        { success: false, message: 'Unauthorized.' },
        { status: 401 }
      );
    }

    const timeframe = body.timeframe;

    if (
      typeof timeframe !== 'string' ||
      !TIMEFRAMES.includes(timeframe as (typeof TIMEFRAMES)[number])
    ) {
      return NextResponse.json(
        {
          success: false,
          message: 'Timeframe must be 1H, 4H, or 1D.',
        },
        { status: 400 }
      );
    }

    const startIndex = Number(body.startIndex ?? 0);
    const requestedBatchSize = Number(
      body.batchSize ?? DEFAULT_BATCH_SIZE
    );

    if (
      !Number.isInteger(startIndex) ||
      startIndex < 0 ||
      !Number.isInteger(requestedBatchSize) ||
      requestedBatchSize < 1
    ) {
      return NextResponse.json(
        {
          success: false,
          message: 'Invalid batch position or size.',
        },
        { status: 400 }
      );
    }

    const batchSize = Math.min(
      requestedBatchSize,
      MAX_BATCH_SIZE
    );

    const sql = getDatabase();

    const rows = (await sql`
      SELECT
        c.candle_time::text AS candle_time,
        c.close::text AS close,
        i.ema_20::text AS ema_20,
        i.ema_50::text AS ema_50,
        i.ema_200::text AS ema_200,
        i.rsi_14::text AS rsi_14,
        i.macd::text AS macd,
        i.macd_signal::text AS macd_signal,
        i.atr_14::text AS atr_14
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON i.instrument = c.instrument
        AND i.timeframe = c.timeframe
        AND i.candle_time = c.candle_time
      WHERE c.instrument = ${INSTRUMENT}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
      ORDER BY c.candle_time ASC
    `) as unknown as MarketRow[];

    if (rows.length < 200) {
      return NextResponse.json(
        {
          success: false,
          message: 'At least 200 candles with indicators are required.',
          availableCandles: rows.length,
        },
        { status: 400 }
      );
    }

    const allRecords = classifyRegimes(rows, timeframe);

    if (allRecords.length === 0) {
      return NextResponse.json(
        {
          success: false,
          message: 'No valid regime records could be calculated.',
        },
        { status: 400 }
      );
    }

    if (startIndex >= allRecords.length) {
      return NextResponse.json({
        success: true,
        message: 'All regime batches have already been processed.',
        timeframe,
        totalCandles: allRecords.length,
        startIndex,
        nextIndex: allRecords.length,
        savedRecords: 0,
        hasMore: false,
      });
    }

    const endIndex = Math.min(
      startIndex + batchSize,
      allRecords.length
    );

    const batch = allRecords.slice(startIndex, endIndex);

    const saved = await sql`
      INSERT INTO market_regimes (
        instrument,
        timeframe,
        candle_time,
        trend_regime,
        volatility_regime,
        confidence,
        reasons
      )
      SELECT
        instrument,
        timeframe,
        candle_time,
        trend_regime,
        volatility_regime,
        confidence,
        reasons
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
      AS item(
        instrument text,
        timeframe text,
        candle_time bigint,
        trend_regime text,
        volatility_regime text,
        confidence numeric,
        reasons jsonb
      )
      ON CONFLICT (instrument, timeframe, candle_time)
      DO UPDATE SET
        trend_regime = EXCLUDED.trend_regime,
        volatility_regime = EXCLUDED.volatility_regime,
        confidence = EXCLUDED.confidence,
        reasons = EXCLUDED.reasons,
        calculated_at = NOW()
      RETURNING id
    `;

    const stats = await sql`
      SELECT
        COUNT(*)::text AS total_count,
        COUNT(*) FILTER (
          WHERE trend_regime = 'UPTREND'
        )::text AS uptrend_count,
        COUNT(*) FILTER (
          WHERE trend_regime = 'DOWNTREND'
        )::text AS downtrend_count,
        COUNT(*) FILTER (
          WHERE trend_regime = 'SIDEWAYS'
        )::text AS sideways_count,
        COUNT(*) FILTER (
          WHERE volatility_regime = 'HIGH'
        )::text AS high_volatility_count
      FROM market_regimes
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${timeframe}
    `;

    return NextResponse.json({
      success: true,
      message: 'Market regime batch completed.',
      instrument: INSTRUMENT,
      timeframe,
      totalCandles: allRecords.length,
      startIndex,
      endIndex,
      nextIndex: endIndex,
      batchSize: batch.length,
      savedRecords: saved.length,
      databaseTotal: Number(stats[0].total_count),
      uptrendCount: Number(stats[0].uptrend_count),
      downtrendCount: Number(stats[0].downtrend_count),
      sidewaysCount: Number(stats[0].sideways_count),
      highVolatilityCount: Number(stats[0].high_volatility_count),
      hasMore: endIndex < allRecords.length,
      calculatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      'Market regime calculation failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );

    return NextResponse.json(
      {
        success: false,
        message: 'Market regime calculation failed.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown server error.',
      },
      { status: 500 }
    );
  }
}
