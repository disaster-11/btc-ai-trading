
import type { StrategyField } from './strategy-spec';
import type { StrategyMarketData } from './strategy-evaluator';

export interface StrategyCandleSnapshot {
  candleTime: number;
  marketData: StrategyMarketData;
  regime?: {
    trend: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
    volatility: 'HIGH' | 'NORMAL';
  } | null;
}

type RawStrategyCandleRow = Record<string, unknown>;

const MARKET_FIELDS: StrategyField[] = [
  'open',
  'high',
  'low',
  'close',
  'volume',
  'ema_20',
  'ema_50',
  'ema_200',
  'rsi_14',
  'macd',
  'macd_signal',
  'macd_histogram',
  'atr_14',
  'volume_sma_20',
  'return_1',
  'return_3',
  'return_6',
  'return_24',
];

function parseNumber(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return null;
  }

  if (
    typeof value !== 'number' &&
    typeof value !== 'string'
  ) {
    return null;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    return null;
  }

  return parsed;
}

function parseCandleTime(value: unknown): number | null {
  const parsed = parseNumber(value);

  if (
    parsed === null ||
    !Number.isSafeInteger(parsed) ||
    parsed <= 0
  ) {
    return null;
  }

  return parsed;
}

export function parseStrategyCandleRow(
  row: RawStrategyCandleRow,
): StrategyCandleSnapshot | null {
  const candleTime = parseCandleTime(row.candle_time);

  if (candleTime === null) {
    return null;
  }

  const marketData: StrategyMarketData = {};

  for (const field of MARKET_FIELDS) {
    marketData[field] = parseNumber(row[field]);
  }

  const { open, high, low, close, volume } = marketData;

  // 필수 가격 데이터의 누락 여부와 타입을 검사한다.
  if (
    typeof open !== 'number' ||
    typeof high !== 'number' ||
    typeof low !== 'number' ||
    typeof close !== 'number' ||
    typeof volume !== 'number'
  ) {
    return null;
  }

  // 비정상적인 가격 및 거래량을 차단한다.
  if (
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0 ||
    volume < 0 ||
    high < low ||
    high < open ||
    high < close ||
    low > open ||
    low > close
  ) {
    return null;
  }

  const trend = row.trend_regime;
  const volatility = row.volatility_regime;
  const regime: StrategyCandleSnapshot['regime'] =
    (trend === 'UPTREND' || trend === 'DOWNTREND' || trend === 'SIDEWAYS') &&
    (volatility === 'HIGH' || volatility === 'NORMAL')
      ? { trend, volatility }
      : null;

  return {
    candleTime,
    marketData,
    regime,
  };
}

export function validateStrategyCandleSequence(
  candles: StrategyCandleSnapshot[],
): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (candles.length === 0) {
    return {
      valid: false,
      errors: ['전략 평가에 사용할 캔들 데이터가 없습니다.'],
    };
  }

  for (let i = 1; i < candles.length; i++) {
    const previous = candles[i - 1];
    const current = candles[i];

    if (current.candleTime <= previous.candleTime) {
      errors.push(
        `캔들 시간 순서 또는 중복 오류: index ${i}`,
      );

      break;
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function getStrategyEvaluationPair(
  candles: StrategyCandleSnapshot[],
  index: number,
): {
  current: StrategyMarketData;
  previous: StrategyMarketData;
} | null {
  if (
    !Number.isInteger(index) ||
    index <= 0 ||
    index >= candles.length
  ) {
    return null;
  }

  return {
    current: candles[index].marketData,
    previous: candles[index - 1].marketData,
  };
}
