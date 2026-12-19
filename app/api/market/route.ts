import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const intervals = [
  { key: '1w', bar: '1Wutc' },
  { key: '1d', bar: '1Dutc' },
  { key: '4h', bar: '4H' },
  { key: '1h', bar: '1H' },
] as const;

type IntervalKey = (typeof intervals)[number]['key'];

interface OhlcvCandle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface SwingPoint {
  index: number;
  ts: number;
  price: number;
  rsi: number;
}

interface DivergenceSignal {
  type: 'regular_bullish' | 'regular_bearish' | 'hidden_bullish' | 'hidden_bearish' | 'none';
  label: string;
  detail: string;
  basis: string;
}

interface SrLevel {
  price: number;
  touches: number;
  distancePct: number;
  basis: string;
}

interface VolumeAnalysis {
  latestVolume: number;
  prevVolume: number;
  changeVsPrevPct: number | null;
  sma20Volume: number;
  rvol20: number | null;
  direction: 'surge_bullish' | 'surge_bearish' | 'contraction' | 'normal';
  label: string;
  basis: string;
}

function emaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function ema(values: number[], period: number): number {
  const series = emaSeries(values, period);
  return series[series.length - 1] ?? 0;
}

function rsiSeries(values: number[], period = 14): number[] {
  if (values.length === 0) return [];
  const out: number[] = new Array(values.length).fill(50);
  if (values.length <= period) return out;

  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function rsi(values: number[], period = 14): number {
  const series = rsiSeries(values, period);
  return series[series.length - 1] ?? 50;
}

function detectRsiDivergence(candles: OhlcvCandle[], period = 14, leftRight = 2): DivergenceSignal {
  const basis = `확정봉 RSI(${period}), 좌우 ${leftRight}봉 스윙 피벗, 최근 40봉 비교`;
  if (candles.length < period + leftRight * 2 + 5) {
    return { type: 'none', label: '데이터 부족', detail: '다이버전스 계산용 캔들이 부족합니다.', basis };
  }

  const closes = candles.map((c) => c.close);
  const rsiArr = rsiSeries(closes, period);
  const startIdx = Math.max(period + leftRight, candles.length - 40);

  const swingHighs: SwingPoint[] = [];
  const swingLows: SwingPoint[] = [];

  for (let i = startIdx; i < candles.length - leftRight; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - leftRight; j <= i + leftRight; j++) {
      if (j === i) continue;
      if (candles[j].high >= candles[i].high) isHigh = false;
      if (candles[j].low <= candles[i].low) isLow = false;
    }
    if (isHigh) swingHighs.push({ index: i, ts: candles[i].ts, price: candles[i].high, rsi: rsiArr[i] });
    if (isLow) swingLows.push({ index: i, ts: candles[i].ts, price: candles[i].low, rsi: rsiArr[i] });
  }

  if (swingLows.length >= 2) {
    const prev = swingLows[swingLows.length - 2];
    const curr = swingLows[swingLows.length - 1];
    if (curr.price < prev.price && curr.rsi > prev.rsi + 1.5) {
      return {
        type: 'regular_bullish',
        label: '일반 상승 다이버전스',
        detail: `저점 하락(${prev.price.toFixed(0)}→${curr.price.toFixed(0)}) 대비 RSI 상승(${prev.rsi.toFixed(1)}→${curr.rsi.toFixed(1)})`,
        basis,
      };
    }
    if (curr.price > prev.price && curr.rsi < prev.rsi - 1.5) {
      return {
        type: 'hidden_bullish',
        label: '히든 상승 다이버전스',
        detail: `저점 상승(${prev.price.toFixed(0)}→${curr.price.toFixed(0)}) 대비 RSI 하락(${prev.rsi.toFixed(1)}→${curr.rsi.toFixed(1)})`,
        basis,
      };
    }
  }

  if (swingHighs.length >= 2) {
    const prev = swingHighs[swingHighs.length - 2];
    const curr = swingHighs[swingHighs.length - 1];
    if (curr.price > prev.price && curr.rsi < prev.rsi - 1.5) {
      return {
        type: 'regular_bearish',
        label: '일반 하락 다이버전스',
        detail: `고점 상승(${prev.price.toFixed(0)}→${curr.price.toFixed(0)}) 대비 RSI 하락(${prev.rsi.toFixed(1)}→${curr.rsi.toFixed(1)})`,
        basis,
      };
    }
    if (curr.price < prev.price && curr.rsi > prev.rsi + 1.5) {
      return {
        type: 'hidden_bearish',
        label: '히든 하락 다이버전스',
        detail: `고점 하락(${prev.price.toFixed(0)}→${curr.price.toFixed(0)}) 대비 RSI 상승(${prev.rsi.toFixed(1)}→${curr.rsi.toFixed(1)})`,
        basis,
      };
    }
  }

  return { type: 'none', label: '신호 없음', detail: '최근 스윙 기준 뚜렷한 다이버전스 미발생', basis };
}

function detectSupportResistance(candles: OhlcvCandle[], windowSize = 3, tolerancePct = 0.008) {
  const latest = candles[candles.length - 1];
  const currentPrice = latest?.close ?? 0;
  const basis = `최근 ${Math.min(candles.length, 80)}개 확정봉 좌우 ${windowSize}봉 피벗, ±${(tolerancePct * 100).toFixed(1)}% 클러스터링`;

  const slice = candles.slice(-80);
  const rawLevels: { price: number; touches: number }[] = [];

  for (let i = windowSize; i < slice.length - windowSize; i++) {
    let isPivotHigh = true;
    let isPivotLow = true;
    for (let j = i - windowSize; j <= i + windowSize; j++) {
      if (j === i) continue;
      if (slice[j].high > slice[i].high) isPivotHigh = false;
      if (slice[j].low < slice[i].low) isPivotLow = false;
    }
    const candidates = [
      ...(isPivotHigh ? [slice[i].high] : []),
      ...(isPivotLow ? [slice[i].low] : []),
    ];

    for (const p of candidates) {
      const existing = rawLevels.find((lvl) => Math.abs(lvl.price - p) / Math.max(p, 1) <= tolerancePct);
      if (existing) {
        existing.price = (existing.price * existing.touches + p) / (existing.touches + 1);
        existing.touches += 1;
      } else {
        rawLevels.push({ price: p, touches: 1 });
      }
    }
  }

  const supports: SrLevel[] = rawLevels
    .filter((lvl) => lvl.price < currentPrice)
    .sort((a, b) => b.price - a.price)
    .slice(0, 3)
    .map((lvl) => ({
      price: Number(lvl.price.toFixed(2)),
      touches: lvl.touches,
      distancePct: Number((((lvl.price - currentPrice) / Math.max(currentPrice, 1)) * 100).toFixed(2)),
      basis,
    }));

  const resistances: SrLevel[] = rawLevels
    .filter((lvl) => lvl.price > currentPrice)
    .sort((a, b) => a.price - b.price)
    .slice(0, 3)
    .map((lvl) => ({
      price: Number(lvl.price.toFixed(2)),
      touches: lvl.touches,
      distancePct: Number((((lvl.price - currentPrice) / Math.max(currentPrice, 1)) * 100).toFixed(2)),
      basis,
    }));

  return { supports, resistances, basis };
}

function analyzeVolume(candles: OhlcvCandle[]): VolumeAnalysis {
  const basis = '확정봉 거래량 기준 직전봉 대비 변화율 및 20봉 단순이동평균(RVOL)';
  if (candles.length < 2) {
    return {
      latestVolume: 0,
      prevVolume: 0,
      changeVsPrevPct: null,
      sma20Volume: 0,
      rvol20: null,
      direction: 'normal',
      label: '데이터 부족',
      basis,
    };
  }

  const latest = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const smaSlice = candles.slice(-20);
  const sma20Volume = smaSlice.reduce((sum, c) => sum + c.volume, 0) / smaSlice.length;

  const changeVsPrevPct =
    prev.volume > 0 ? Number((((latest.volume - prev.volume) / prev.volume) * 100).toFixed(2)) : null;
  const rvol20 = sma20Volume > 0 ? Number((latest.volume / sma20Volume).toFixed(2)) : null;

  const isBull = latest.close >= latest.open;
  let direction: VolumeAnalysis['direction'] = 'normal';
  let label = '보통 거래량';

  if (rvol20 !== null && rvol20 >= 1.5) {
    direction = isBull ? 'surge_bullish' : 'surge_bearish';
    label = isBull ? '상승 거래량 급증' : '하락 거래량 급증';
  } else if (rvol20 !== null && rvol20 <= 0.65) {
    direction = 'contraction';
    label = '거래량 위축';
  }

  return {
    latestVolume: Number(latest.volume.toFixed(2)),
    prevVolume: Number(prev.volume.toFixed(2)),
    changeVsPrevPct,
    sma20Volume: Number(sma20Volume.toFixed(2)),
    rvol20,
    direction,
    label,
    basis,
  };
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function GET() {
  try {
    const [tickerResult, ...candleResults] = await Promise.allSettled([
      fetchJsonWithTimeout('https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT'),
      ...intervals.map(({ bar }) =>
        fetchJsonWithTimeout(`https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=${bar}&limit=100`)
      ),
    ]);

    if (tickerResult.status !== 'fulfilled') {
      throw new Error('OKX ticker request failed');
    }
    const tickerJson = tickerResult.value;
    if (tickerJson?.code !== '0' || !tickerJson?.data?.[0]) {
      throw new Error(`OKX ticker error: ${tickerJson?.msg || tickerJson?.code || 'unknown'}`);
    }

    const ticker = tickerJson.data[0];
    const last = Number(ticker.last);
    const open24h = Number(ticker.open24h);
    if (!Number.isFinite(last) || !Number.isFinite(open24h) || open24h <= 0) {
      throw new Error('Invalid OKX ticker values');
    }

    const candles: Record<string, { close: number; rsi: number; ema20: number; ema50: number }> = {};
    const analyticsByTf: Record<
      string,
      {
        divergence: DivergenceSignal;
        supportResistance: ReturnType<typeof detectSupportResistance>;
        volume: VolumeAnalysis;
      }
    > = {};

    const validCandlesCount = candleResults.filter((r) => r.status === 'fulfilled').length;
    if (validCandlesCount === 0) {
      throw new Error('All OKX candle requests failed');
    }

    for (let i = 0; i < intervals.length; i++) {
      const key: IntervalKey = intervals[i].key;
      const res = candleResults[i];
      if (res.status !== 'fulfilled') continue;

      const json = res.value;
      if (json?.code !== '0' || !Array.isArray(json?.data)) continue;

      // OKX returns newest first. Keep only confirmed candles, then restore chronological order.
      const ohlcv: OhlcvCandle[] = (json.data as string[][])
        .filter((row) => row[8] === '1')
        .map((row) => ({
          ts: Number(row[0]),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          volume: Number(row[5]),
        }))
        .filter(
          (c) =>
            Number.isFinite(c.ts) &&
            Number.isFinite(c.open) &&
            Number.isFinite(c.high) &&
            Number.isFinite(c.low) &&
            Number.isFinite(c.close) &&
            Number.isFinite(c.volume)
        )
        .reverse();

      const closes = ohlcv.map((c) => c.close);
      if (closes.length < 51) continue;

      candles[key] = {
        close: closes[closes.length - 1],
        rsi: rsi(closes),
        ema20: ema(closes, 20),
        ema50: ema(closes, 50),
      };

      analyticsByTf[key] = {
        divergence: detectRsiDivergence(ohlcv, 14, 2),
        supportResistance: detectSupportResistance(ohlcv, 3, 0.008),
        volume: analyzeVolume(ohlcv),
      };
    }

    const [fundingRes, oiRes, lsRes] = await Promise.allSettled([
      fetchJsonWithTimeout('https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP'),
      fetchJsonWithTimeout('https://www.okx.com/api/v5/public/open-interest?instId=BTC-USDT-SWAP'),
      fetchJsonWithTimeout('https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=BTC&period=1H'),
    ]);

    let fundingRate: {
      rate: number | null;
      ratePct: string | null;
      nextFundingTime: string | null;
      basis: string;
      status: 'ok' | 'unavailable';
    } = {
      rate: null,
      ratePct: null,
      nextFundingTime: null,
      basis: 'OKX 공개 API /api/v5/public/funding-rate (BTC-USDT-SWAP)',
      status: 'unavailable',
    };

    if (fundingRes.status === 'fulfilled' && fundingRes.value?.code === '0' && fundingRes.value?.data?.[0]) {
      const f = fundingRes.value.data[0];
      const rate = Number(f.fundingRate);
      if (Number.isFinite(rate)) {
        fundingRate = {
          rate,
          ratePct: (rate * 100).toFixed(4),
          nextFundingTime: f.nextFundingTime ? new Date(Number(f.nextFundingTime)).toISOString() : null,
          basis: 'OKX 공개 API /api/v5/public/funding-rate (BTC-USDT-SWAP)',
          status: 'ok',
        };
      }
    }

    let openInterest: {
      oiCcy: number | null;
      oi: number | null;
      unit: string;
      basis: string;
      status: 'ok' | 'unavailable';
    } = {
      oiCcy: null,
      oi: null,
      unit: 'BTC',
      basis: 'OKX 공개 API /api/v5/public/open-interest (BTC-USDT-SWAP)',
      status: 'unavailable',
    };

    if (oiRes.status === 'fulfilled' && oiRes.value?.code === '0' && oiRes.value?.data?.[0]) {
      const o = oiRes.value.data[0];
      const oiCcy = Number(o.oiCcy);
      const oi = Number(o.oi);
      if (Number.isFinite(oiCcy) || Number.isFinite(oi)) {
        openInterest = {
          oiCcy: Number.isFinite(oiCcy) ? oiCcy : null,
          oi: Number.isFinite(oi) ? oi : null,
          unit: 'BTC',
          basis: 'OKX 공개 API /api/v5/public/open-interest (BTC-USDT-SWAP)',
          status: 'ok',
        };
      }
    }

    let longShortRatio: {
      ratio: number | null;
      longPct: number | null;
      shortPct: number | null;
      timestamp: string | null;
      basis: string;
      status: 'ok' | 'unavailable';
    } = {
      ratio: null,
      longPct: null,
      shortPct: null,
      timestamp: null,
      basis: 'OKX 공개 API /api/v5/rubik/stat/contracts/long-short-account-ratio (ccy=BTC, 1H)',
      status: 'unavailable',
    };

    if (lsRes.status === 'fulfilled' && lsRes.value?.code === '0' && Array.isArray(lsRes.value?.data) && lsRes.value.data[0]) {
      const row = lsRes.value.data[0];
      const ratio = Number(Array.isArray(row) ? row[1] : row.longShortRatio ?? row.ratio);
      const ts = Number(Array.isArray(row) ? row[0] : row.ts);
      if (Number.isFinite(ratio) && ratio > 0) {
        const longPct = Number(((ratio / (1 + ratio)) * 100).toFixed(2));
        const shortPct = Number((100 - longPct).toFixed(2));
        longShortRatio = {
          ratio: Number(ratio.toFixed(2)),
          longPct,
          shortPct,
          timestamp: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
          basis: 'OKX 공개 API /api/v5/rubik/stat/contracts/long-short-account-ratio (ccy=BTC, 1H)',
          status: 'ok',
        };
      }
    }

    return NextResponse.json({
      price: String(last),
      change: (((last - open24h) / open24h) * 100).toFixed(2),
      candles,
      derivatives: {
        fundingRate,
        openInterest,
        longShortRatio,
      },
      analytics: analyticsByTf,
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
