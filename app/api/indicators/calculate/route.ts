
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { isResearchAuthorized } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const INSTRUMENT = 'BTC-USDT';
const TIMEFRAMES = ['1H', '4H', '1D'] as const;
const DEFAULT_BATCH_SIZE = 5000;
const MAX_BATCH_SIZE = 5000;

interface Candle {
  candle_time: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

interface IndicatorRecord {
  instrument: string;
  timeframe: string;
  candle_time: string;
  ema_20: number | null;
  ema_50: number | null;
  ema_200: number | null;
  rsi_14: number | null;
  macd: number | null;
  macd_signal: number | null;
  macd_histogram: number | null;
  atr_14: number | null;
  volume_sma_20: number | null;
  return_1: number | null;
  return_3: number | null;
  return_6: number | null;
  return_24: number | null;
}

function ema(values: number[], period: number): number[] {
  const result: number[] = [];
  const alpha = 2 / (period + 1);

  if (values.length === 0) return result;

  let previous = values[0];
  result.push(previous);

  for (let i = 1; i < values.length; i++) {
    previous = values[i] * alpha + previous * (1 - alpha);
    result.push(previous);
  }

  return result;
}

function emaNullable(
  values: (number | null)[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = [];
  const alpha = 2 / (period + 1);
  let previous: number | null = null;

  for (const value of values) {
    if (value === null) {
      result.push(null);
      continue;
    }

    if (previous === null) previous = value;
    else previous = value * alpha + previous * (1 - alpha);

    result.push(previous);
  }

  return result;
}

function calculateRsi(
  closes: number[],
  period = 14
): (number | null)[] {
  const result: (number | null)[] = Array(closes.length).fill(null);

  if (closes.length <= period) return result;

  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];

    if (change > 0) gainSum += change;
    else lossSum += Math.abs(change);
  }

  let averageGain = gainSum / period;
  let averageLoss = lossSum / period;

  function getRsi(gain: number, loss: number): number {
    if (gain === 0 && loss === 0) return 50;
    if (loss === 0) return 100;

    const rs = gain / loss;
    return 100 - 100 / (1 + rs);
  }

  result[period] = getRsi(averageGain, averageLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    averageGain =
      (averageGain * (period - 1) + gain) / period;

    averageLoss =
      (averageLoss * (period - 1) + loss) / period;

    result[i] = getRsi(averageGain, averageLoss);
  }

  return result;
}

function calculateAtr(
  candles: Candle[],
  period = 14
): (number | null)[] {
  const result: (number | null)[] =
    Array(candles.length).fill(null);

  const trueRanges: number[] = [];

  for (let i = 0; i < candles.length; i++) {
    const high = Number(candles[i].high);
    const low = Number(candles[i].low);
    const previousClose =
      i > 0 ? Number(candles[i - 1].close) : null;

    const trueRange =
      previousClose === null
        ? high - low
        : Math.max(
            high - low,
            Math.abs(high - previousClose),
            Math.abs(low - previousClose)
          );

    trueRanges.push(trueRange);

    if (i === period - 1) {
      result[i] =
        trueRanges.reduce((sum, value) => sum + value, 0) /
        period;
    } else if (i >= period) {
      result[i] =
        ((result[i - 1] as number) * (period - 1) +
          trueRange) /
        period;
    }
  }

  return result;
}

function calculateIndicators(
  candles: Candle[],
  timeframe: string
): IndicatorRecord[] {
  const closes = candles.map((c) => Number(c.close));
  const volumes = candles.map((c) => Number(c.volume));

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const ema200 = ema(closes, 200);

  const rsi14 = calculateRsi(closes, 14);
  const atr14 = calculateAtr(candles, 14);

  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);

  const macd: (number | null)[] = closes.map(
    (_, i) => (i >= 25 ? ema12[i] - ema26[i] : null)
  );

  const macdSignal = emaNullable(macd, 9);

  function round(value: number | null): number | null {
    if (value === null || !Number.isFinite(value)) {
      return null;
    }

    return Number(value.toFixed(10));
  }

  function volumeAverage(index: number): number | null {
    if (index < 19) return null;

    let total = 0;

    for (let i = index - 19; i <= index; i++) {
      total += volumes[i];
    }

    return total / 20;
  }

  function calculateReturn(
    index: number,
    period: number
  ): number | null {
    if (index < period || closes[index - period] === 0) {
      return null;
    }

    return (
      (closes[index] / closes[index - period] - 1) * 100
    );
  }

  return candles.map((candle, i) => ({
    instrument: INSTRUMENT,
    timeframe,
    candle_time: candle.candle_time,
    ema_20: round(ema20[i]),
    ema_50: round(ema50[i]),
    ema_200: round(ema200[i]),
    rsi_14: round(rsi14[i]),
    macd: round(macd[i]),
    macd_signal: round(macdSignal[i]),
    macd_histogram:
      macd[i] !== null && macdSignal[i] !== null
        ? round(macd[i]! - macdSignal[i]!)
        : null,
    atr_14: round(atr14[i]),
    volume_sma_20: round(volumeAverage(i)),
    return_1: round(calculateReturn(i, 1)),
    return_3: round(calculateReturn(i, 3)),
    return_6: round(calculateReturn(i, 6)),
    return_24: round(calculateReturn(i, 24)),
  }));
}

export async function POST(request: NextRequest) {
  try {
    const secret = process.env.HISTORY_IMPORT_SECRET;

    if (!secret) {
      return NextResponse.json(
        {
          success: false,
          message: 'Indicator calculation secret is not configured.',
        },
        { status: 500 }
      );
    }

    const body = await request.json();

    if (!isResearchAuthorized(request) && (
      typeof body.secret !== 'string' ||
      body.secret.length === 0 ||
      body.secret !== secret
    )) {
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

    const candles = (await sql`
      SELECT
        candle_time::text AS candle_time,
        open::text AS open,
        high::text AS high,
        low::text AS low,
        close::text AS close,
        volume::text AS volume
      FROM market_candles
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${timeframe}
        AND confirmed = TRUE
      ORDER BY candle_time ASC
    `) as unknown as Candle[];

    if (candles.length < 200) {
      return NextResponse.json(
        {
          success: false,
          message: 'At least 200 confirmed candles are required.',
          availableCandles: candles.length,
        },
        { status: 400 }
      );
    }

    if (startIndex >= candles.length) {
      return NextResponse.json({
        success: true,
        message: 'All indicator batches have already been processed.',
        timeframe,
        totalCandles: candles.length,
        startIndex,
        nextIndex: candles.length,
        savedRecords: 0,
        hasMore: false,
      });
    }

    for (const candle of candles) {
      const values = [
        candle.open,
        candle.high,
        candle.low,
        candle.close,
        candle.volume,
      ].map(Number);

      if (!values.every(Number.isFinite)) {
        throw new Error('Invalid candle data detected.');
      }
    }

    const allRecords = calculateIndicators(candles, timeframe);

    const endIndex = Math.min(
      startIndex + batchSize,
      allRecords.length
    );

    const batch = allRecords.slice(startIndex, endIndex);

    const saved = await sql`
      INSERT INTO candle_indicators (
        instrument,
        timeframe,
        candle_time,
        ema_20,
        ema_50,
        ema_200,
        rsi_14,
        macd,
        macd_signal,
        macd_histogram,
        atr_14,
        volume_sma_20,
        return_1,
        return_3,
        return_6,
        return_24
      )
      SELECT
        instrument,
        timeframe,
        candle_time,
        ema_20,
        ema_50,
        ema_200,
        rsi_14,
        macd,
        macd_signal,
        macd_histogram,
        atr_14,
        volume_sma_20,
        return_1,
        return_3,
        return_6,
        return_24
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
      AS item(
        instrument text,
        timeframe text,
        candle_time bigint,
        ema_20 numeric,
        ema_50 numeric,
        ema_200 numeric,
        rsi_14 numeric,
        macd numeric,
        macd_signal numeric,
        macd_histogram numeric,
        atr_14 numeric,
        volume_sma_20 numeric,
        return_1 numeric,
        return_3 numeric,
        return_6 numeric,
        return_24 numeric
      )
      ON CONFLICT (instrument, timeframe, candle_time)
      DO UPDATE SET
        ema_20 = EXCLUDED.ema_20,
        ema_50 = EXCLUDED.ema_50,
        ema_200 = EXCLUDED.ema_200,
        rsi_14 = EXCLUDED.rsi_14,
        macd = EXCLUDED.macd,
        macd_signal = EXCLUDED.macd_signal,
        macd_histogram = EXCLUDED.macd_histogram,
        atr_14 = EXCLUDED.atr_14,
        volume_sma_20 = EXCLUDED.volume_sma_20,
        return_1 = EXCLUDED.return_1,
        return_3 = EXCLUDED.return_3,
        return_6 = EXCLUDED.return_6,
        return_24 = EXCLUDED.return_24,
        calculated_at = NOW()
      RETURNING id
    `;

    const stats = await sql`
      SELECT
        COUNT(*)::text AS total_count,
        COUNT(rsi_14)::text AS rsi_count,
        COUNT(ema_200)::text AS ema200_count,
        COUNT(macd_signal)::text AS macd_signal_count
      FROM candle_indicators
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${timeframe}
    `;

    return NextResponse.json({
      success: true,
      message: 'Indicator batch completed.',
      instrument: INSTRUMENT,
      timeframe,
      totalCandles: candles.length,
      startIndex,
      endIndex,
      nextIndex: endIndex,
      batchSize: batch.length,
      savedRecords: saved.length,
      databaseTotal: Number(stats[0].total_count),
      validRsiRecords: Number(stats[0].rsi_count),
      validEma200Records: Number(stats[0].ema200_count),
      validMacdSignalRecords: Number(
        stats[0].macd_signal_count
      ),
      hasMore: endIndex < candles.length,
      calculatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      'Indicator calculation failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );

    return NextResponse.json(
      {
        success: false,
        message: 'Indicator calculation failed.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown server error.',
      },
      { status: 500 }
    );
  }
}
