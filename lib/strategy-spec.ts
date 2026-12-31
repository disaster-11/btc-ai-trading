
/**
 * AI Strategy Specification v1
 *
 * AI가 생성하는 전략을 안전하고 일관된 JSON 규격으로 제한한다.
 * 이 파일은 전략 규격과 검증만 담당하며 백테스트를 실행하지 않는다.
 */

export const STRATEGY_SPEC_VERSION = 1 as const;

export const SUPPORTED_TIMEFRAMES = ['1H', '4H', '1D'] as const;

export const SUPPORTED_DIRECTIONS = [
  'LONG_ONLY',
  'SHORT_ONLY',
  'BOTH',
] as const;

export const SUPPORTED_STRATEGY_TYPES = [
  'TREND_FOLLOWING',
  'MOMENTUM',
  'MEAN_REVERSION',
  'VOLATILITY',
  'VOLUME',
  'PRICE_ACTION',
  'HYBRID',
] as const;

export const SUPPORTED_FIELDS = [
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
] as const;

export const SUPPORTED_OPERATORS = [
  'GT',
  'GTE',
  'LT',
  'LTE',
  'EQ',
  'CROSS_ABOVE',
  'CROSS_BELOW',
] as const;

export type StrategyTimeframe =
  (typeof SUPPORTED_TIMEFRAMES)[number];

export type StrategyDirection =
  (typeof SUPPORTED_DIRECTIONS)[number];

export type StrategyType =
  (typeof SUPPORTED_STRATEGY_TYPES)[number];

export type StrategyField =
  (typeof SUPPORTED_FIELDS)[number];

export type StrategyOperator =
  (typeof SUPPORTED_OPERATORS)[number];

export type StrategyOperand =
  | {
      type: 'FIELD';
      value: StrategyField;
    }
  | {
      type: 'NUMBER';
      value: number;
    };

export interface StrategyCondition {
  left: StrategyOperand;
  operator: StrategyOperator;
  right: StrategyOperand;
}

export interface StrategyConditionGroup {
  logic: 'ALL' | 'ANY';
  conditions: StrategyCondition[];
}

export interface StrategyEntryRules {
  long?: StrategyConditionGroup;
  short?: StrategyConditionGroup;
}

export interface StrategyExitRules {
  stopLossPct: number;
  takeProfitPct: number;
  exitOnOppositeSignal: boolean;
  maxHoldingBars: number;
}

export interface StrategyRiskRules {
  positionSizePct: number;
}

export type StrategyTrendRegime = 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS' | 'ANY';
export type StrategyVolatilityRegime = 'HIGH' | 'NORMAL' | 'ANY';

export interface StrategyRegimeTarget {
  trend: StrategyTrendRegime;
  volatility: StrategyVolatilityRegime;
}

export interface StrategySpec {
  specVersion: typeof STRATEGY_SPEC_VERSION;
  name: string;
  description: string;
  instrument: 'BTC-USDT';
  timeframe: StrategyTimeframe;
  direction: StrategyDirection;
  strategyType: StrategyType;
  hypothesis: string;
  targetRegime: StrategyRegimeTarget;
  entry: StrategyEntryRules;
  exit: StrategyExitRules;
  risk: StrategyRiskRules;
}

export interface StrategyValidationResult {
  valid: boolean;
  errors: string[];
  strategy?: StrategySpec;
}

const MAX_NAME_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_HYPOTHESIS_LENGTH = 1000;
const MAX_CONDITIONS_PER_SIDE = 20;
const MAX_NUMBER_VALUE = 1_000_000_000_000;

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowedKeys: string[],
): boolean {
  return Object.keys(value).every((key) =>
    allowedKeys.includes(key),
  );
}

function isOneOf<T extends readonly string[]>(
  value: unknown,
  allowed: T,
): value is T[number] {
  return (
    typeof value === 'string' &&
    allowed.includes(value)
  );
}

function isText(
  value: unknown,
  minLength: number,
  maxLength: number,
): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length >= minLength &&
    value.trim().length <= maxLength
  );
}

function validateOperand(
  value: unknown,
  location: string,
  errors: string[],
): value is StrategyOperand {
  if (!isRecord(value)) {
    errors.push(`${location}: 피연산자는 객체여야 합니다.`);
    return false;
  }

  if (
    !hasOnlyKeys(value, ['type', 'value'])
  ) {
    errors.push(`${location}: 허용되지 않은 속성이 있습니다.`);
    return false;
  }

  if (value.type === 'FIELD') {
    if (!isOneOf(value.value, SUPPORTED_FIELDS)) {
      errors.push(
        `${location}: 지원하지 않는 지표 또는 가격 필드입니다.`,
      );
      return false;
    }

    return true;
  }

  if (value.type === 'NUMBER') {
    if (
      typeof value.value !== 'number' ||
      !Number.isFinite(value.value) ||
      Math.abs(value.value) > MAX_NUMBER_VALUE
    ) {
      errors.push(
        `${location}: 숫자는 유한한 값이어야 하며 허용 범위를 초과할 수 없습니다.`,
      );
      return false;
    }

    return true;
  }

  const receivedType = typeof value.type === 'string'
    ? value.type.slice(0, 40)
    : String(value.type);
  errors.push(
    `${location}: type은 FIELD 또는 NUMBER만 허용됩니다. 받은 type: ${receivedType}`,
  );

  return false;
}

function validateCondition(
  value: unknown,
  index: number,
  side: string,
  errors: string[],
): value is StrategyCondition {
  const location = `${side} 조건 ${index + 1}`;

  if (!isRecord(value)) {
    errors.push(`${location}: 객체 형식이 아닙니다.`);
    return false;
  }

  if (
    !hasOnlyKeys(value, ['left', 'operator', 'right'])
  ) {
    errors.push(`${location}: 허용되지 않은 속성이 있습니다.`);
    return false;
  }

  const leftValid = validateOperand(
    value.left,
    `${location} 왼쪽`,
    errors,
  );

  const rightValid = validateOperand(
    value.right,
    `${location} 오른쪽`,
    errors,
  );

  const operatorValid = isOneOf(
    value.operator,
    SUPPORTED_OPERATORS,
  );

  if (!operatorValid) {
    errors.push(
      `${location}: 지원하지 않는 비교 연산자입니다.`,
    );
  }

  return leftValid && rightValid && operatorValid;
}

function validateConditionGroup(
  value: unknown,
  side: 'long' | 'short',
  errors: string[],
): value is StrategyConditionGroup {
  if (!isRecord(value)) {
    errors.push(`${side} 진입 조건은 객체여야 합니다.`);
    return false;
  }

  if (!hasOnlyKeys(value, ['logic', 'conditions'])) {
    errors.push(
      `${side} 진입 조건에 허용되지 않은 속성이 있습니다.`,
    );
    return false;
  }

  if (value.logic !== 'ALL' && value.logic !== 'ANY') {
    errors.push(
      `${side} 조건 logic은 ALL 또는 ANY여야 합니다.`,
    );
  }

  if (
    !Array.isArray(value.conditions) ||
    value.conditions.length === 0 ||
    value.conditions.length > MAX_CONDITIONS_PER_SIDE
  ) {
    errors.push(
      `${side} 조건은 1개 이상 ${MAX_CONDITIONS_PER_SIDE}개 이하여야 합니다.`,
    );
    return false;
  }

  let allValid = true;

  value.conditions.forEach((condition, index) => {
    if (
      !validateCondition(
        condition,
        index,
        side,
        errors,
      )
    ) {
      allValid = false;
    }
  });

  return (
    allValid &&
    (value.logic === 'ALL' || value.logic === 'ANY')
  );
}

export function validateStrategySpec(
  input: unknown,
): StrategyValidationResult {
  const errors: string[] = [];

  if (!isRecord(input)) {
    return {
      valid: false,
      errors: ['전략 데이터는 JSON 객체여야 합니다.'],
    };
  }

  const allowedKeys = [
    'specVersion',
    'name',
    'description',
    'instrument',
    'timeframe',
    'direction',
    'strategyType',
    'hypothesis',
    'targetRegime',
    'entry',
    'exit',
    'risk',
  ];

  if (!hasOnlyKeys(input, allowedKeys)) {
    errors.push('전략에 허용되지 않은 최상위 속성이 있습니다.');
  }

  if (input.specVersion !== STRATEGY_SPEC_VERSION) {
    errors.push('지원하지 않는 전략 규격 버전입니다.');
  }

  if (!isText(input.name, 1, MAX_NAME_LENGTH)) {
    errors.push(`전략 이름은 1~${MAX_NAME_LENGTH}자여야 합니다.`);
  }

  if (
    !isText(
      input.description,
      1,
      MAX_DESCRIPTION_LENGTH,
    )
  ) {
    errors.push(
      `전략 설명은 1~${MAX_DESCRIPTION_LENGTH}자여야 합니다.`,
    );
  }

  if (input.instrument !== 'BTC-USDT') {
    errors.push('현재 지원하는 종목은 BTC-USDT뿐입니다.');
  }

  if (!isOneOf(input.timeframe, SUPPORTED_TIMEFRAMES)) {
    errors.push('지원하지 않는 시간봉입니다.');
  }

  if (!isOneOf(input.direction, SUPPORTED_DIRECTIONS)) {
    errors.push('지원하지 않는 매매 방향입니다.');
  }

  if (
    !isOneOf(
      input.strategyType,
      SUPPORTED_STRATEGY_TYPES,
    )
  ) {
    errors.push('지원하지 않는 전략 유형입니다.');
  }

  if (
    !isText(
      input.hypothesis,
      1,
      MAX_HYPOTHESIS_LENGTH,
    )
  ) {
    errors.push(
      `전략 가설은 1~${MAX_HYPOTHESIS_LENGTH}자여야 합니다.`,
    );
  }

  let targetRegimeValid = true;
  if (
    !isRecord(input.targetRegime) ||
    !hasOnlyKeys(input.targetRegime, ['trend', 'volatility']) ||
    !isOneOf(input.targetRegime.trend, ['UPTREND', 'DOWNTREND', 'SIDEWAYS'] as const) ||
    !isOneOf(input.targetRegime.volatility, ['HIGH', 'NORMAL'] as const)
  ) {
    errors.push('목표 시장 레짐은 UPTREND/DOWNTREND/SIDEWAYS 중 하나와 HIGH/NORMAL 변동성을 반드시 지정해야 합니다.');
    targetRegimeValid = false;
  }

  // 진입 조건
  let entryValid = true;

  if (
    !isRecord(input.entry) ||
    !hasOnlyKeys(input.entry, ['long', 'short'])
  ) {
    errors.push('진입 조건 구조가 올바르지 않습니다.');
    entryValid = false;
  } else {
    const hasLong = input.entry.long !== undefined;
    const hasShort = input.entry.short !== undefined;

    if (
      input.direction === 'LONG_ONLY' &&
      (!hasLong || hasShort)
    ) {
      errors.push(
        'LONG_ONLY 전략에는 long 조건만 있어야 합니다.',
      );
      entryValid = false;
    }

    if (
      input.direction === 'SHORT_ONLY' &&
      (!hasShort || hasLong)
    ) {
      errors.push(
        'SHORT_ONLY 전략에는 short 조건만 있어야 합니다.',
      );
      entryValid = false;
    }

    if (
      input.direction === 'BOTH' &&
      (!hasLong || !hasShort)
    ) {
      errors.push(
        'BOTH 전략에는 long과 short 조건이 모두 필요합니다.',
      );
      entryValid = false;
    }

    if (
      hasLong &&
      !validateConditionGroup(
        input.entry.long,
        'long',
        errors,
      )
    ) {
      entryValid = false;
    }

    if (
      hasShort &&
      !validateConditionGroup(
        input.entry.short,
        'short',
        errors,
      )
    ) {
      entryValid = false;
    }
  }

  // 손절·익절 및 보유 시간
  let exitValid = true;

  if (
    !isRecord(input.exit) ||
    !hasOnlyKeys(input.exit, [
      'stopLossPct',
      'takeProfitPct',
      'exitOnOppositeSignal',
      'maxHoldingBars',
    ])
  ) {
    errors.push('청산 규칙 구조가 올바르지 않습니다.');
    exitValid = false;
  } else {
    const stopLossPct = input.exit.stopLossPct;
    const takeProfitPct = input.exit.takeProfitPct;
    const maxHoldingBars = input.exit.maxHoldingBars;

    if (
      typeof stopLossPct !== 'number' ||
      !Number.isFinite(stopLossPct) ||
      stopLossPct < 0.001 ||
      stopLossPct > 0.2
    ) {
      errors.push(
        '손절 비율은 0.001~0.2 사이의 숫자여야 합니다.',
      );
      exitValid = false;
    }

    if (
      typeof takeProfitPct !== 'number' ||
      !Number.isFinite(takeProfitPct) ||
      takeProfitPct < 0.001 ||
      takeProfitPct > 0.2
    ) {
      errors.push(
        '익절 비율은 0.001~0.2 사이의 숫자여야 합니다.',
      );
      exitValid = false;
    }

    if (typeof input.exit.exitOnOppositeSignal !== 'boolean') {
      errors.push('반대 신호 청산 설정은 true 또는 false여야 합니다.');
      exitValid = false;
    }

    if (
      typeof maxHoldingBars !== 'number' ||
      !Number.isSafeInteger(maxHoldingBars) ||
      maxHoldingBars < 1 ||
      maxHoldingBars > 1000
    ) {
      errors.push(
        '최대 보유 봉 수는 1~1000 사이의 정수여야 합니다.',
      );
      exitValid = false;
    }
  }

  // 포지션 크기
  let riskValid = true;

  if (
    !isRecord(input.risk) ||
    !hasOnlyKeys(input.risk, ['positionSizePct'])
  ) {
    errors.push('위험 관리 설정 구조가 올바르지 않습니다.');
    riskValid = false;
  } else {
    const positionSizePct = input.risk.positionSizePct;

    if (
      typeof positionSizePct !== 'number' ||
      !Number.isFinite(positionSizePct) ||
      positionSizePct < 1 ||
      positionSizePct > 100
    ) {
      errors.push(
        '포지션 크기는 자본의 1~100% 범위여야 합니다.',
      );
      riskValid = false;
    }
  }

  if (
    errors.length > 0 ||
    !targetRegimeValid ||
    !entryValid ||
    !exitValid ||
    !riskValid
  ) {
    return {
      valid: false,
      errors,
    };
  }

  // 검증을 통과한 데이터만 표준 타입으로 반환한다.
  return {
    valid: true,
    errors: [],
    strategy: input as unknown as StrategySpec,
  };
}
