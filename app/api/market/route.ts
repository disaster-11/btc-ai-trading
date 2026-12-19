import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

const intervals = [
  { key: '1w', bar: '1Wutc' },
  { key: '1d', bar: '1Dutc' },
  { key: '4h', bar: '4H' },
  { key: '1h', bar: '1H' },
] as const;

function ema(values: number[], period: number) {
  const k = 2 / (period + 1);
  let value = values[0] ?? 0;
  for (let i = 1; i < values.length; i++) value = values[i] * k + value * (1 - k);
  return value;
}
function rsi(values: number[], period = 14) {
  if (values.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

export async function GET() {
  try {
    const [tickerResponse, ...candleResponses] = await Promise.all([
      fetch('https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT', { cache: 'no-store' }),
      ...intervals.map(({ bar }) =>
        fetch(`https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=${bar}&limit=100`, { cache: 'no-store' })
      ),
    ]);

    if (!tickerResponse.ok || candleResponses.some((response) => !response.ok)) {
      throw new Error('OKX HTTP request failed');
    }

    const tickerJson = await tickerResponse.json();
    if (tickerJson.code !== '0' || !tickerJson.data?.[0]) {
      throw new Error(`OKX ticker error: ${tickerJson.msg || tickerJson.code}`);
    }

    const ticker = tickerJson.data[0];
    const last = Number(ticker.last);
    const open24h = Number(ticker.open24h);
    if (!Number.isFinite(last) || !Number.isFinite(open24h) || open24h <= 0) {
      throw new Error('Invalid OKX ticker values');
    }

    const candles: Record<string, { close: number; rsi: number; ema20: number; ema50: number }> = {};
    for (let i = 0; i < intervals.length; i++) {
      const json = await candleResponses[i].json();
      if (json.code !== '0' || !Array.isArray(json.data)) {
        throw new Error(`OKX candle error (${intervals[i].key}): ${json.msg || json.code}`);
      }
      // OKX returns newest first. Keep only confirmed candles, then restore chronological order.
      const closes = json.data
        .filter((row: string[]) => row[8] === '1')
        .map((row: string[]) => Number(row[4]))
        .filter((value: number) => Number.isFinite(value))
        .reverse();

      if (closes.length < 51) throw new Error(`Not enough confirmed candles for ${intervals[i].key}`);

      candles[intervals[i].key] = {
        close: closes[closes.length - 1],
        rsi: rsi(closes),
        ema20: ema(closes, 20),
        ema50: ema(closes, 50),
      };
    }

    return NextResponse.json({
      price: String(last),
      change: (((last - open24h) / open24h) * 100).toFixed(2),
      candles,
      updatedAt: new Date().toISOString(),
      source: 'OKX',
      instrument: 'BTC-USDT',
    });
  } catch (error) {
    console.error('OKX market data error:', error);
    return NextResponse.json(
      { error: 'OKX 시장 데이터 조회 실패', detail: error instanceof Error ? error.message : 'Unknown error' },
      { status: 502 }
    );
  }
}
