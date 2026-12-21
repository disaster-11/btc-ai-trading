
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const OKX_URL = 'https://www.okx.com/api/v5/market/history-candles';
const INSTRUMENT = 'BTC-USDT';
const ALLOWED_TIMEFRAMES = ['1H', '4H', '1D'] as const;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;

interface OKXResponse {
  code: string;
  msg: string;
  data: string[][];
}

export async function POST(request: NextRequest) {
  try {
    const secret = process.env.HISTORY_IMPORT_SECRET;

    if (!secret) {
      return NextResponse.json(
        { success: false, message: 'Import secret is not configured.' },
        { status: 500 }
      );
    }

    const body = await request.json();
    const timeframe = typeof body.timeframe === 'string' ? body.timeframe.toUpperCase() : '1H';

    if (!ALLOWED_TIMEFRAMES.includes(timeframe as (typeof ALLOWED_TIMEFRAMES)[number])) {
      return NextResponse.json({ success: false, message: 'Timeframe must be 1H, 4H, or 1D.' }, { status: 400 });
    }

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

    const requestedPages = Number(body.pages ?? 5);

    if (
      !Number.isInteger(requestedPages) ||
      requestedPages < 1 ||
      requestedPages > MAX_PAGES
    ) {
      return NextResponse.json(
        {
          success: false,
          message: `Pages must be between 1 and ${MAX_PAGES}.`,
        },
        { status: 400 }
      );
    }

    const sql = getDatabase();

    const oldestResult = await sql`
      SELECT MIN(candle_time)::text AS oldest_time
      FROM market_candles
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${timeframe}
    `;

    let cursor: string | null =
      oldestResult[0].oldest_time
        ? String(oldestResult[0].oldest_time)
        : null;

    let totalFetched = 0;
    let totalInserted = 0;
    let completedPages = 0;
    let lastPageCount = 0;
    let canContinue = true;

    for (let page = 0; page < requestedPages; page++) {
      const params = new URLSearchParams({
        instId: INSTRUMENT,
        bar: timeframe,
        limit: String(PAGE_SIZE),
      });

      if (cursor) {
        params.set('after', cursor);
      }

      const response = await fetch(
        `${OKX_URL}?${params.toString()}`,
        {
          method: 'GET',
          cache: 'no-store',
          signal: AbortSignal.timeout(15000),
        }
      );

      if (!response.ok) {
        throw new Error(`OKX HTTP error: ${response.status}`);
      }

      const result = (await response.json()) as OKXResponse;

      if (result.code !== '0') {
        throw new Error(`OKX API error: ${result.msg}`);
      }

      if (!Array.isArray(result.data) || result.data.length === 0) {
        canContinue = false;
        break;
      }

      const candles = result.data.map((row) => ({
        ts: row[0],
        open: row[1],
        high: row[2],
        low: row[3],
        close: row[4],
        volume: row[5],
        volumeCurrency: row[6],
        volumeQuote: row[7],
        confirmed: row[8],
      }));

      lastPageCount = candles.length;
      totalFetched += candles.length;

      const validCandles = candles.filter((candle) => {
        const values = [
          candle.ts,
          candle.open,
          candle.high,
          candle.low,
          candle.close,
          candle.volume,
        ].map(Number);

        return (
          candle.confirmed === '1' &&
          values.every(Number.isFinite) &&
          Number(values[0]) > 0 &&
          Number(values[1]) > 0 &&
          Number(values[2]) > 0 &&
          Number(values[3]) > 0 &&
          Number(values[4]) > 0 &&
          Number(values[5]) >= 0 &&
          Number(candle.high) >= Number(candle.low) &&
          Number(candle.high) >= Number(candle.open) &&
          Number(candle.high) >= Number(candle.close) &&
          Number(candle.low) <= Number(candle.open) &&
          Number(candle.low) <= Number(candle.close)
        );
      });

      if (validCandles.length > 0) {
        const records = validCandles.map((candle) => ({
          instrument: INSTRUMENT,
          timeframe,
          candle_time: candle.ts,
          open: candle.open,
          high: candle.high,
          low: candle.low,
          close: candle.close,
          volume: candle.volume,
          volume_currency: candle.volumeCurrency,
          volume_quote: candle.volumeQuote,
          confirmed: true,
        }));

        const inserted = await sql`
          INSERT INTO market_candles (
            instrument,
            timeframe,
            candle_time,
            open,
            high,
            low,
            close,
            volume,
            volume_currency,
            volume_quote,
            confirmed
          )
          SELECT
            instrument,
            timeframe,
            candle_time,
            open,
            high,
            low,
            close,
            volume,
            volume_currency,
            volume_quote,
            confirmed
          FROM jsonb_to_recordset(
            ${JSON.stringify(records)}::jsonb
          ) AS item(
            instrument text,
            timeframe text,
            candle_time bigint,
            open numeric,
            high numeric,
            low numeric,
            close numeric,
            volume numeric,
            volume_currency numeric,
            volume_quote numeric,
            confirmed boolean
          )
          ON CONFLICT (instrument, timeframe, candle_time)
          DO NOTHING
          RETURNING id
        `;

        totalInserted += inserted.length;
      }

      const timestamps = candles
        .map((candle) => Number(candle.ts))
        .filter(Number.isFinite);

      if (timestamps.length === 0) {
        canContinue = false;
        break;
      }

      const nextCursor = Math.min(...timestamps).toString();

      if (cursor && BigInt(nextCursor) >= BigInt(cursor)) {
        canContinue = false;
        break;
      }

      cursor = nextCursor;
      completedPages += 1;

      if (candles.length < PAGE_SIZE) {
        canContinue = false;
        break;
      }
    }

    const stats = await sql`
      SELECT
        COUNT(*)::text AS total_count,
        MIN(candle_time)::text AS oldest_time,
        MAX(candle_time)::text AS newest_time
      FROM market_candles
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${timeframe}
    `;

    const hasMore =
      canContinue &&
      completedPages === requestedPages &&
      lastPageCount === PAGE_SIZE;

    return NextResponse.json({
      success: true,
      message: 'Historical candle import completed.',
      instrument: INSTRUMENT,
      timeframe,
      pagesProcessed: completedPages,
      fetched: totalFetched,
      inserted: totalInserted,
      databaseTotal: Number(stats[0].total_count),
      oldestCandle: stats[0].oldest_time,
      newestCandle: stats[0].newest_time,
      nextCursor: cursor,
      hasMore,
    });
  } catch (error) {
    console.error(
      'Historical import failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );

    return NextResponse.json(
      {
        success: false,
        message: 'Historical data import failed.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown server error.',
      },
      { status: 500 }
    );
  }
}
