
import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  buildMarketSignaturePayload,
  MARKET_SIGNATURE_TTL_MS,
  type MarketIntegrityPayload,
} from '../../../lib/market-integrity';
export const dynamic = 'force-dynamic';

const intervals = [
  { key: '1w', bar: '1Wutc' },
  { key: '1d', bar: '1Dutc' },
  { key: '4h', bar: '4H' },
  { key: '1h', bar: '1H' },
  { key: '15m', bar: '15m' },
  { key: '5m', bar: '5m' },
] as const;

type IntervalKey = (typeof intervals)[number]['key'];

interface Candle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface SwingPoint {
  index: number;
  price: number;
  rsi: number;
}

interface Divergence {
  type:
    | 'regular_bullish'
    | 'regular_bearish'
    | 'hidden_bullish'
    | 'hidden_bearish'
    | 'none';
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
  direction:
    | 'surge_bullish'
    | 'surge_bearish'
    | 'contraction'
    | 'normal';
  label: string;
  basis: string;
}

async function fetchJson(
  url: string,
  timeoutMs = 8000,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`OKX HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function emaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];

  const multiplier = 2 / (period + 1);
  const result = [values[0]];

  for (let i = 1; i < values.length; i++) {
    result.push(
      values[i] * multiplier +
        result[i - 1] * (1 - multiplier),
    );
  }

  return result;
}

function rsiSeries(values: number[], period = 14): number[] {
  const result = new Array(values.length).fill(50);

  if (values.length <= period) return result;

  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i <= period; i++) {
    const difference = values[i] - values[i - 1];

    if (difference > 0) gainSum += difference;
    else lossSum -= difference;
  }

  let averageGain = gainSum / period;
  let averageLoss = lossSum / period;

  const calculate = () => {
    if (averageGain === 0 && averageLoss === 0) return 50;
    if (averageLoss === 0) return 100;
    if (averageGain === 0) return 0;

    const rs = averageGain / averageLoss;
    return 100 - 100 / (1 + rs);
  };

  result[period] = calculate();

  for (let i = period + 1; i < values.length; i++) {
    const difference = values[i] - values[i - 1];

    const gain = Math.max(difference, 0);
    const loss = Math.max(-difference, 0);

    averageGain =
      (averageGain * (period - 1) + gain) / period;

    averageLoss =
      (averageLoss * (period - 1) + loss) / period;

    result[i] = calculate();
  }

  return result;
}

function detectDivergence(
  candles: Candle[],
  period = 14,
  width = 2,
): Divergence {
  const basis =
    `확정봉 RSI(${period}), 좌우 ${width}봉 피벗, 최근 40봉 비교`;

  if (candles.length < period + width * 2 + 5) {
    return {
      type: 'none',
      label: '데이터 부족',
      detail: '다이버전스 계산용 데이터가 부족합니다.',
      basis,
    };
  }

  const rsi = rsiSeries(candles.map((c) => c.close), period);
  const start = Math.max(period + width, candles.length - 40);

  const highs: SwingPoint[] = [];
  const lows: SwingPoint[] = [];

  for (let i = start; i < candles.length - width; i++) {
    let isHigh = true;
    let isLow = true;

    for (let j = i - width; j <= i + width; j++) {
      if (j === i) continue;

      if (candles[j].high >= candles[i].high) isHigh = false;
      if (candles[j].low <= candles[i].low) isLow = false;
    }

    if (isHigh) {
      highs.push({
        index: i,
        price: candles[i].high,
        rsi: rsi[i],
      });
    }

    if (isLow) {
      lows.push({
        index: i,
        price: candles[i].low,
        rsi: rsi[i],
      });
    }
  }

  if (lows.length >= 2) {
    const previous = lows[lows.length - 2];
    const current = lows[lows.length - 1];

    if (
      current.price < previous.price &&
      current.rsi > previous.rsi + 1.5
    ) {
      return {
        type: 'regular_bullish',
        label: '일반 상승 다이버전스',
        detail: '가격 저점은 하락했지만 RSI 저점은 상승했습니다.',
        basis,
      };
    }

    if (
      current.price > previous.price &&
      current.rsi < previous.rsi - 1.5
    ) {
      return {
        type: 'hidden_bullish',
        label: '히든 상승 다이버전스',
        detail: '가격 저점은 상승했지만 RSI 저점은 하락했습니다.',
        basis,
      };
    }
  }

  if (highs.length >= 2) {
    const previous = highs[highs.length - 2];
    const current = highs[highs.length - 1];

    if (
      current.price > previous.price &&
      current.rsi < previous.rsi - 1.5
    ) {
      return {
        type: 'regular_bearish',
        label: '일반 하락 다이버전스',
        detail: '가격 고점은 상승했지만 RSI 고점은 하락했습니다.',
        basis,
      };
    }

    if (
      current.price < previous.price &&
      current.rsi > previous.rsi + 1.5
    ) {
      return {
        type: 'hidden_bearish',
        label: '히든 하락 다이버전스',
        detail: '가격 고점은 하락했지만 RSI 고점은 상승했습니다.',
        basis,
      };
    }
  }

  return {
    type: 'none',
    label: '신호 없음',
    detail: '최근 스윙 기준 뚜렷한 다이버전스가 없습니다.',
    basis,
  };
}

function detectSupportResistance(
  candles: Candle[],
  windowSize = 3,
  tolerancePct = 0.008,
) {
  const currentPrice = candles[candles.length - 1]?.close ?? 0;
  const slice = candles.slice(-80);

  const basis =
    `최근 ${slice.length}개 확정봉, 좌우 ${windowSize}봉 피벗, ` +
    `±${(tolerancePct * 100).toFixed(1)}% 클러스터링`;

  const levels: { price: number; touches: number }[] = [];

  for (
    let i = windowSize;
    i < slice.length - windowSize;
    i++
  ) {
    let pivotHigh = true;
    let pivotLow = true;

    for (let j = i - windowSize; j <= i + windowSize; j++) {
      if (j === i) continue;

      if (slice[j].high > slice[i].high) pivotHigh = false;
      if (slice[j].low < slice[i].low) pivotLow = false;
    }

    const candidates: number[] = [];

    if (pivotHigh) candidates.push(slice[i].high);
    if (pivotLow) candidates.push(slice[i].low);

    for (const price of candidates) {
      const existing = levels.find(
        (level) =>
          Math.abs(level.price - price) /
            Math.max(price, 1) <=
          tolerancePct,
      );

      if (existing) {
        existing.price =
          (existing.price * existing.touches + price) /
          (existing.touches + 1);

        existing.touches += 1;
      } else {
        levels.push({ price, touches: 1 });
      }
    }
  }

  const supports: SrLevel[] = levels
    .filter((level) => level.price < currentPrice)
    .sort((a, b) => b.price - a.price)
    .slice(0, 3)
    .map((level) => ({
      price: Number(level.price.toFixed(2)),
      touches: level.touches,
      distancePct: Number(
        (((level.price - currentPrice) / currentPrice) * 100).toFixed(2),
      ),
      basis,
    }));

  const resistances: SrLevel[] = levels
    .filter((level) => level.price > currentPrice)
    .sort((a, b) => a.price - b.price)
    .slice(0, 3)
    .map((level) => ({
      price: Number(level.price.toFixed(2)),
      touches: level.touches,
      distancePct: Number(
        (((level.price - currentPrice) / currentPrice) * 100).toFixed(2),
      ),
      basis,
    }));

  return { supports, resistances, basis };
}

function analyzeVolume(candles: Candle[]): VolumeAnalysis {
  const basis =
    '확정봉 거래량, 직전봉 대비 변화율 및 20봉 평균 거래량';

  const latest = candles[candles.length - 1];
  const previous = candles[candles.length - 2];

  if (!latest || !previous) {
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

  const previousVolumes = candles.slice(-21, -1);
  const averageVolume =
    previousVolumes.reduce((sum, candle) => sum + candle.volume, 0) /
    previousVolumes.length;

  const changeVsPrevPct =
    previous.volume > 0
      ? Number(
          (
            ((latest.volume - previous.volume) / previous.volume) *
            100
          ).toFixed(2),
        )
      : null;

  const rvol20 =
    averageVolume > 0
      ? Number((latest.volume / averageVolume).toFixed(2))
      : null;

  const isBullish = latest.close >= latest.open;

  let direction: VolumeAnalysis['direction'] = 'normal';
  let label = '보통 거래량';

  if (rvol20 !== null && rvol20 >= 1.5) {
    direction = isBullish ? 'surge_bullish' : 'surge_bearish';
    label = isBullish ? '상승 거래량 급증' : '하락 거래량 급증';
  } else if (rvol20 !== null && rvol20 <= 0.65) {
    direction = 'contraction';
    label = '거래량 위축';
  }

  return {
    latestVolume: Number(latest.volume.toFixed(4)),
    prevVolume: Number(previous.volume.toFixed(4)),
    changeVsPrevPct,
    sma20Volume: Number(averageVolume.toFixed(4)),
    rvol20,
    direction,
    label,
    basis,
  };
}

function parseCandles(value: unknown): Candle[] {
  if (!Array.isArray(value)) return [];

  const candles: Candle[] = [];

  for (const row of value) {
    if (!Array.isArray(row) || row.length < 9) continue;

    // OKX confirm=1인 확정봉만 사용
    if (row[8] !== '1') continue;

    const candle: Candle = {
      ts: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
    };

    const values = [
      candle.ts,
      candle.open,
      candle.high,
      candle.low,
      candle.close,
      candle.volume,
    ];

    if (!values.every(Number.isFinite)) continue;

    if (
      candle.ts <= 0 ||
      candle.open <= 0 ||
      candle.high <= 0 ||
      candle.low <= 0 ||
      candle.close <= 0 ||
      candle.volume < 0 ||
      candle.high < Math.max(candle.open, candle.close, candle.low) ||
      candle.low > Math.min(candle.open, candle.close, candle.high)
    ) {
      continue;
    }

    candles.push(candle);
  }

  // OKX 응답은 최신 봉부터 오는 경우가 있으므로 시간순 정렬
  candles.sort((a, b) => a.ts - b.ts);

  // 중복 timestamp 제거
  return candles.filter(
    (candle, index, array) =>
      index === 0 || candle.ts !== array[index - 1].ts,
  );
}

function okxData(value: unknown): unknown[] {
  if (!isRecord(value) || value.code !== '0' || !Array.isArray(value.data)) {
    return [];
  }

  return value.data;
}

export async function GET() {
  try {
    const requests = await Promise.allSettled([
      fetchJson(
        'https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT',
      ),
      ...intervals.map(({ bar }) =>
        fetchJson(
          `https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=${bar}&limit=100`,
        ),
      ),
    ]);

    const tickerResult = requests[0];

    if (tickerResult.status !== 'fulfilled') {
      throw new Error('OKX ticker 요청에 실패했습니다.');
    }

    const tickerRows = okxData(tickerResult.value);

    if (tickerRows.length === 0 || !isRecord(tickerRows[0])) {
      throw new Error('OKX ticker 데이터가 올바르지 않습니다.');
    }

    const ticker = tickerRows[0];
    const last = numberValue(ticker.last);
    const open24h = numberValue(ticker.open24h);

    if (
      last === null ||
      open24h === null ||
      last <= 0 ||
      open24h <= 0
    ) {
      throw new Error('OKX 가격 데이터가 유효하지 않습니다.');
    }

    const candles: Record<
      string,
      {
        ts: number;
        open: number;
        high: number;
        low: number;
        close: number;
        previousClose: number | null;
        rsi: number;
        ema20: number;
        ema50: number;
      }
    > = {};

    const analytics: Record<
      string,
      {
        divergence: Divergence;
        supportResistance: ReturnType<typeof detectSupportResistance>;
        volume: VolumeAnalysis;
      }
    > = {};

    let validTimeframes = 0;

    for (let i = 0; i < intervals.length; i++) {
      const key: IntervalKey = intervals[i].key;
      const result = requests[i + 1];

      if (result.status !== 'fulfilled') continue;

      const rows = okxData(result.value);
      const ohlcv = parseCandles(rows);

      if (ohlcv.length < 51) continue;

      const closes = ohlcv.map((candle) => candle.close);

      const rsiValues = rsiSeries(closes, 14);
      const ema20Values = emaSeries(closes, 20);
      const ema50Values = emaSeries(closes, 50);

      const latestCandle = ohlcv[ohlcv.length - 1];
      const previousCandle = ohlcv[ohlcv.length - 2];

      candles[key] = {
        ts: latestCandle.ts,
        open: latestCandle.open,
        high: latestCandle.high,
        low: latestCandle.low,
        close: latestCandle.close,
        previousClose: previousCandle?.close ?? null,
        rsi: rsiValues[rsiValues.length - 1],
        ema20: ema20Values[ema20Values.length - 1],
        ema50: ema50Values[ema50Values.length - 1],
      };

      analytics[key] = {
        divergence: detectDivergence(ohlcv),
        supportResistance: detectSupportResistance(ohlcv),
        volume: analyzeVolume(ohlcv),
      };

      validTimeframes++;
    }

    if (validTimeframes === 0) {
      throw new Error('유효한 확정봉 데이터를 가져오지 못했습니다.');
    }

    const derivativeResults = await Promise.allSettled([
      fetchJson(
        'https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP',
      ),
      fetchJson(
        'https://www.okx.com/api/v5/public/open-interest?instId=BTC-USDT-SWAP',
      ),
      fetchJson(
        'https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=BTC&period=1H',
      ),
    ]);

    const fundingRows =
      derivativeResults[0].status === 'fulfilled'
        ? okxData(derivativeResults[0].value)
        : [];

    const oiRows =
      derivativeResults[1].status === 'fulfilled'
        ? okxData(derivativeResults[1].value)
        : [];

    const longShortRows =
      derivativeResults[2].status === 'fulfilled'
        ? okxData(derivativeResults[2].value)
        : [];

    let fundingRate = {
      rate: null as number | null,
      ratePct: null as string | null,
      nextFundingTime: null as string | null,
      basis: 'OKX BTC-USDT-SWAP 펀딩비',
      status: 'unavailable' as 'ok' | 'unavailable',
    };

    if (fundingRows.length > 0 && isRecord(fundingRows[0])) {
      const rate = numberValue(fundingRows[0].fundingRate);
      const nextTime = numberValue(fundingRows[0].nextFundingTime);

      if (rate !== null) {
        fundingRate = {
          rate,
          ratePct: (rate * 100).toFixed(4),
          nextFundingTime:
            nextTime !== null && nextTime > 0
              ? new Date(nextTime).toISOString()
              : null,
          basis: 'OKX BTC-USDT-SWAP 펀딩비',
          status: 'ok',
        };
      }
    }

    let openInterest = {
      oiCcy: null as number | null,
      oi: null as number | null,
      oiCcyUnit: 'BTC',
      oiUnit: 'contracts',
      basis: 'OKX BTC-USDT-SWAP 미결제약정',
      status: 'unavailable' as 'ok' | 'unavailable',
    };

    if (oiRows.length > 0 && isRecord(oiRows[0])) {
      const oiCcy = numberValue(oiRows[0].oiCcy);
      const oi = numberValue(oiRows[0].oi);

      if (
        (oiCcy !== null && oiCcy >= 0) ||
        (oi !== null && oi >= 0)
      ) {
        openInterest = {
          oiCcy: oiCcy !== null && oiCcy >= 0 ? oiCcy : null,
          oi: oi !== null && oi >= 0 ? oi : null,
          oiCcyUnit: 'BTC',
          oiUnit: 'contracts',
          basis: 'OKX BTC-USDT-SWAP 미결제약정',
          status: 'ok',
        };
      }
    }

    let longShortRatio = {
      ratio: null as number | null,
      longPct: null as number | null,
      shortPct: null as number | null,
      timestamp: null as string | null,
      basis: 'OKX BTC 전체 선물계약 계정 롱숏 비율, 1H',
      status: 'unavailable' as 'ok' | 'unavailable',
    };

    if (longShortRows.length > 0) {
      const row = longShortRows[0];

      let ratio: number | null = null;
      let timestamp: number | null = null;

      if (Array.isArray(row)) {
        timestamp = numberValue(row[0]);
        ratio = numberValue(row[1]);
      } else if (isRecord(row)) {
        timestamp = numberValue(row.ts);
        ratio = numberValue(
          row.longShortRatio ?? row.ratio,
        );
      }

      if (ratio !== null && ratio > 0) {
        const longPct = Number(
          ((ratio / (1 + ratio)) * 100).toFixed(2),
        );

        longShortRatio = {
          ratio: Number(ratio.toFixed(4)),
          longPct,
          shortPct: Number((100 - longPct).toFixed(2)),
          timestamp:
            timestamp !== null && timestamp > 0
              ? new Date(timestamp).toISOString()
              : null,
          basis: 'OKX BTC 전체 선물계약 계정 롱숏 비율, 1H',
          status: 'ok',
        };
      }
    }

    const updatedAt = new Date().toISOString();

    const marketData: Record<string, unknown> = {
      price: String(last),
      change: (
        ((last - open24h) / open24h) *
        100
      ).toFixed(2),
      candles,
      derivatives: {
        fundingRate,
        openInterest,
        longShortRatio,
      },
      analytics,
      updatedAt,
      source: 'OKX',
      instrument: 'BTC-USDT',
    };

    const secret = process.env.MARKET_SIGNING_SECRET;

    if (!secret || secret.trim().length < 32) {
      return NextResponse.json(
        {
          ...marketData,
          integrity: null,
          warning: 'MARKET_SIGNING_SECRET 환경변수 설정이 필요합니다.',
        },
      );
    }

    const issuedAt = updatedAt;
    const expiresAt = new Date(
      Date.parse(issuedAt) + MARKET_SIGNATURE_TTL_MS,
    ).toISOString();

    const signingInput = buildMarketSignaturePayload(
      marketData,
      issuedAt,
      expiresAt,
    );

    const signature = crypto
      .createHmac('sha256', secret)
      .update(signingInput)
      .digest('hex');

    const integrity: MarketIntegrityPayload = {
      algorithm: 'HMAC-SHA256',
      issuedAt,
      expiresAt,
      signature,
    };

    return NextResponse.json({
      ...marketData,
      integrity,
    });
  } catch (error) {
    console.error('OKX market data error:', error);

    return NextResponse.json(
      {
        error: 'OKX 시장 데이터 조회 실패',
        detail:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      },
      { status: 502 },
    );
  }
}
