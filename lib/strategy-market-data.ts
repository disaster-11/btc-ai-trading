
import type { StrategyField } from './strategy-spec';
import type { StrategyMarketData } from './strategy-evaluator';

export interface StrategyCandleSnapshot {
  candleTime: number;
  marketData: StrategyMarketData;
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

/**
 * DB에서 조회한 원본 캔들과 지표를
 * 전략 평가 엔진이 사용할 수 있는 표준 형식으로 변환한다.
 *
 * 누락된 지표는 0으로 대체하지 않고 null로 유지한다.
 * 지표가 준비되지 않은 구간에서 잘못된 진입 신호가
 * 발생하는 것을 방지하기 위함이다.
 */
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

  // 원본 가격 데이터는 반드시 유효해야 한다.
  if (
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    volume === null
  ) {
    return null;
  }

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

  return {
    candleTime,
    marketData,
  };
}

/**
 * 시간순 정렬과 중복 여부를 검사한다.
 *
 * 데이터 누락이나 순서 오류가 있으면
 * 백테스트 전에 발견할 수 있도록 별도 검사한다.
 */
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

/**
 * 현재 봉과 직전 봉을 평가 엔진에 전달한다.
 *
 * 첫 번째 봉은 직전 봉이 없으므로
 * 교차 신호 평가에 사용할 수 없다.
 */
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
