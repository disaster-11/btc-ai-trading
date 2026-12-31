import type { StrategySpec, StrategyRegimeTarget } from './strategy-spec';

type LocalCandidateInput = {
  timeframe: StrategySpec['timeframe'];
  generation: number;
  targets: StrategyRegimeTarget[];
  parentCount: number;
};

type Condition = {
  left: { type: 'FIELD'; value: StrategySpec extends never ? never : string } | { type: 'NUMBER'; value: number };
  operator: 'GT' | 'GTE' | 'LT' | 'LTE';
  right: { type: 'FIELD'; value: string } | { type: 'NUMBER'; value: number };
};

function field(value: string): Condition['left'] {
  return { type: 'FIELD', value };
}

function number(value: number): Condition['right'] {
  return { type: 'NUMBER', value };
}

function condition(
  left: Condition['left'],
  operator: Condition['operator'],
  right: Condition['right'],
): Condition {
  return { left, operator, right };
}

function buildEntry(trend: StrategyRegimeTarget['trend'], variant: number) {
  if (trend === 'UPTREND') {
    const conditions = [
      [
        condition(field('close'), 'GT', field('ema_20')),
        condition(field('ema_20'), 'GT', field('ema_50')),
      ],
      [
        condition(field('close'), 'GT', field('ema_50')),
        condition(field('rsi_14'), 'GTE', number(52 + variant * 2)),
      ],
      [
        condition(field('ema_20'), 'GT', field('ema_50')),
        condition(field('macd_histogram'), 'GT', number(0)),
      ],
    ][variant];

    return { long: { logic: 'ALL' as const, conditions } };
  }

  if (trend === 'DOWNTREND') {
    const conditions = [
      [
        condition(field('close'), 'LT', field('ema_20')),
        condition(field('ema_20'), 'LT', field('ema_50')),
      ],
      [
        condition(field('close'), 'LT', field('ema_50')),
        condition(field('rsi_14'), 'LTE', number(48 - variant * 2)),
      ],
      [
        condition(field('ema_20'), 'LT', field('ema_50')),
        condition(field('macd_histogram'), 'LT', number(0)),
      ],
    ][variant];

    return { short: { logic: 'ALL' as const, conditions } };
  }

  const longConditions = [
    [
      condition(field('rsi_14'), 'LT', number(35)),
      condition(field('close'), 'LT', field('ema_20')),
    ],
    [
      condition(field('rsi_14'), 'LT', number(30)),
      condition(field('return_3'), 'LT', number(-0.005)),
    ],
    [
      condition(field('rsi_14'), 'LT', number(40)),
      condition(field('close'), 'LT', field('ema_50')),
    ],
  ][variant];

  const shortConditions = [
    [
      condition(field('rsi_14'), 'GT', number(65)),
      condition(field('close'), 'GT', field('ema_20')),
    ],
    [
      condition(field('rsi_14'), 'GT', number(70)),
      condition(field('return_3'), 'GT', number(0.005)),
    ],
    [
      condition(field('rsi_14'), 'GT', number(60)),
      condition(field('close'), 'GT', field('ema_50')),
    ],
  ][variant];

  return {
    long: { logic: 'ALL' as const, conditions: longConditions },
    short: { logic: 'ALL' as const, conditions: shortConditions },
  };
}

/**
 * Deterministic candidate generation keeps research independent from external
 * model availability. These are research seeds, not pre-approved strategies:
 * every candidate must pass the existing TRAIN/VALIDATION/independent TEST flow.
 */
export function buildLocalStrategyCandidates(input: LocalCandidateInput): Array<{
  parentIndex?: number;
  strategy: StrategySpec;
}> {
  const { timeframe, generation, targets, parentCount } = input;

  return targets.map((target, index) => {
    const ruleVariant = (generation + index - 1) % 3;
    const riskVariant = (generation * 2 + index - 1) % 5;
    const direction: StrategySpec['direction'] =
      target.trend === 'UPTREND'
        ? 'LONG_ONLY'
        : target.trend === 'DOWNTREND'
          ? 'SHORT_ONLY'
          : 'BOTH';
    const strategyType: StrategySpec['strategyType'] =
      target.trend === 'SIDEWAYS'
        ? 'MEAN_REVERSION'
        : ruleVariant === 1
          ? 'MOMENTUM'
          : 'TREND_FOLLOWING';
    const stopLossPct = [0.012, 0.015, 0.018, 0.014, 0.02][riskVariant];
    const takeProfitPct = [0.024, 0.03, 0.036, 0.028, 0.04][riskVariant];
    const strategy: StrategySpec = {
      specVersion: 1,
      name: `LOCAL-G${generation}-${target.trend}-${target.volatility}-R${riskVariant + 1}-S${ruleVariant + 1}`,
      description: `로컬 규칙 엔진이 생성한 ${target.trend}/${target.volatility} 레짐 연구 후보 규칙 ${ruleVariant + 1}/위험 ${riskVariant + 1}형`,
      instrument: 'BTC-USDT',
      timeframe,
      direction,
      strategyType,
      hypothesis: target.trend === 'UPTREND'
        ? '상승 레짐에서 이동평균 구조 또는 모멘텀 회복을 이용해 추세 방향 진입을 탐색한다.'
        : target.trend === 'DOWNTREND'
          ? '하락 레짐에서 이동평균 하방 구조 또는 음의 모멘텀을 이용해 하락 방향 진입을 탐색한다.'
          : '횡보 레짐에서 RSI 과매수·과매도와 평균 이격을 이용한 회귀 진입을 탐색한다.',
      targetRegime: target,
      entry: buildEntry(target.trend, ruleVariant) as StrategySpec['entry'],
      exit: {
        stopLossPct,
        takeProfitPct,
        exitOnOppositeSignal: true,
        maxHoldingBars: [24, 36, 48, 30, 60][riskVariant],
      },
      risk: {
        positionSizePct: [8, 10, 12, 9, 11][riskVariant],
      },
    };

    return {
      ...(generation > 1 && parentCount > 0
        ? { parentIndex: (index % parentCount) + 1 }
        : {}),
      strategy,
    };
  });
}
