import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const INSTRUMENT = 'BTC-USDT';
const ALLOWED_TIMEFRAMES = ['1H', '4H', '1D'] as const;
const DEFAULT_LIMIT = 300;
const MAX_LIMIT = 300;

interface OKXCandlesResponse {
  code: string;
  msg: string;
  data: string[][];
}

interface ConfirmedCandle {
  candle_time: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  volume_currency: string;
  volume_quote: string;
  confirmed: boolean;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const body = await request.json().catch(() => ({}));
    const timeframe =
      typeof body.timeframe === 'string' ? body.timeframe.toUpperCase() : '1H';
    const requestedLimit = Number(body.limit ?? DEFAULT_LIMIT);

    if (!ALLOWED_TIMEFRAMES.includes(timeframe as (typeof ALLOWED_TIMEFRAMES)[number])) {
      return NextResponse.json(
        { success: false, message: '지원 시간봉은 1H, 4H, 1D입니다.' },
        { status: 400 },
      );
    }

    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_LIMIT) {
      return NextResponse.json(
        { success: false, message: `limit은 1~${MAX_LIMIT} 범위여야 합니다.` },
        { status: 400 },
      );
    }

    const params = new URLSearchParams({
      instId: INSTRUMENT,
      bar: timeframe,
      limit: String(requestedLimit),
    });

    const response = await fetch(
      `https://www.okx.com/api/v5/market/candles?${params.toString()}`,
      { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(15000) },
    );

    if (!response.ok) {
      throw new Error(`OKX HTTP 오류: ${response.status}`);
    }

    const payload = (await response.json()) as OKXCandlesResponse;
    if (payload.code !== '0' || !Array.isArray(payload.data)) {
      throw new Error(`OKX API 오류: ${payload.msg || payload.code}`);
    }

    const candles: ConfirmedCandle[] = payload.data
      .filter((row) => Array.isArray(row) && row.length >= 9 && row[8] === '1')
      .map((row) => ({
        candle_time: row[0],
        open: row[1],
        high: row[2],
        low: row[3],
        close: row[4],
        volume: row[5],
        volume_currency: row[6],
        volume_quote: row[7],
        confirmed: true,
      }))
      .filter((candle) => {
        const values = [
          candle.candle_time,
          candle.open,
          candle.high,
          candle.low,
          candle.close,
          candle.volume,
          candle.volume_currency,
          candle.volume_quote,
        ].map(Number);
        const [timestamp, open, high, low, close, volume] = values;
        return (
          values.every(Number.isFinite) &&
          Number.isSafeInteger(timestamp) &&
          timestamp > 0 &&
          open > 0 &&
          high >= Math.max(open, close, low) &&
          low <= Math.min(open, close) &&
          close > 0 &&
          volume >= 0
        );
      })
      .sort((a, b) => Number(a.candle_time) - Number(b.candle_time));

    if (candles.length === 0) {
      return NextResponse.json(
        {
          success: false,
          message: 'OKX에서 확정된 캔들을 받지 못했습니다. 미확정 진행 중 캔들은 저장하지 않았습니다.',
          instrument: INSTRUMENT,
          timeframe,
          fetched: payload.data.length,
          confirmed: 0,
        },
        { status: 502 },
      );
    }

    const sql = getDatabase();
    const saved = await sql`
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
        x.instrument,
        x.timeframe,
        x.candle_time,
        x.open,
        x.high,
        x.low,
        x.close,
        x.volume,
        x.volume_currency,
        x.volume_quote,
        x.confirmed
      FROM jsonb_to_recordset(${JSON.stringify(
        candles.map((candle) => ({
          instrument: INSTRUMENT,
          timeframe,
          ...candle,
        })),
      )}::jsonb) AS x(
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
      DO UPDATE SET
        open = EXCLUDED.open,
        high = EXCLUDED.high,
        low = EXCLUDED.low,
        close = EXCLUDED.close,
        volume = EXCLUDED.volume,
        volume_currency = EXCLUDED.volume_currency,
        volume_quote = EXCLUDED.volume_quote,
        confirmed = TRUE
      RETURNING candle_time
    `;

    const stats = await sql`
      SELECT
        COUNT(*)::text AS total_count,
        MIN(candle_time)::text AS oldest_time,
        MAX(candle_time)::text AS newest_time
      FROM market_candles
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${timeframe}
        AND confirmed = TRUE
    `;

    return NextResponse.json({
      success: true,
      message: '최신 확정 캔들 동기화가 완료되었습니다. 지표와 레짐은 별도 재계산이 필요합니다.',
      instrument: INSTRUMENT,
      timeframe,
      fetched: payload.data.length,
      confirmed: candles.length,
      insertedOrUpdated: saved.length,
      databaseTotal: Number(stats[0].total_count),
      oldestFetchedCandle: candles[0].candle_time,
      newestFetchedCandle: candles[candles.length - 1].candle_time,
      databaseNewestCandle: stats[0].newest_time,
      indicatorsAndRegimesUpdated: false,
    });
  } catch (error) {
    console.error('Latest market candle refresh failed:', error);
    return NextResponse.json(
      {
        success: false,
        message: '최신 캔들 동기화에 실패했습니다.',
        error: error instanceof Error ? error.message : 'Unknown server error',
      },
      { status: 500 },
    );
  }
}
