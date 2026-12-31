import type {
  StrategyCondition,
  StrategyField,
  StrategyOperand,
  StrategySpec,
  StrategyRegimeTarget,
} from './strategy-spec';

type ParentFeedback = {
  id: string;
  trainMetrics: Record<string, unknown>;
};

type LocalCandidateInput = {
  timeframe: StrategySpec['timeframe'];
  generation: number;
  targets: StrategyRegimeTarget[];
  parents: ParentFeedback[];
};

type Condition = StrategyCondition;

function field(value: StrategyField): StrategyOperand {
  return { type: 'FIELD', value };
}

function number(value: number): StrategyOperand {
  return { type: 'NUMBER', value };
}

function condition(
  left: StrategyOperand,
  operator: Condition['operator'],
  right: StrategyOperand,
): Condition {
  return { left, operator, right };
}

function metric(metrics: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = metrics[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

function buildEntry(
  trend: StrategyRegimeTarget['trend'],
  variant: number,
): StrategySpec['entry'] {
  if (trend === 'UPTREND') {
    const conditions = [
      [
        condition(field('close'), 'GT', field('ema_20')),
        condition(field('ema_20'), 'GT', field('ema_50')),
      ],
      [
        condition(field('close'), 'GT', field('ema_50')),
        condition(field('rsi_14'), 'GTE', number(48 + variant * 3)),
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
        condition(field('rsi_14'), 'LTE', number(52 - variant * 3)),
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
 * Deterministic, feedback-guided candidate mutations. TRAIN metrics influence
 * the next generation's entry-rule variant and risk profile; they never change
 * acceptance thresholds or promote a candidate without the existing gates.
 */
export function buildLocalStrategyCandidates(input: LocalCandidateInput): Array<{
  parentIndex?: number;
  strategy: StrategySpec;
}> {
  const { timeframe, generation, targets, parents } = input;

  return targets.map((target, index) => {
    const parentIndex = parents.length > 0 ? index % parents.length : -1;
    const parent = parentIndex >= 0 ? parents[parentIndex] : null;
    const metrics = parent?.trainMetrics ?? {};

    const profitFactor = metric(metrics, 'profitFactor', 'profit_factor');
    const totalReturnPct = metric(metrics, 'totalReturnPct', 'total_return_pct');
    const totalTrades = metric(metrics, 'totalTrades', 'total_trades', 'tradeCount');
    const maxDrawdownPct = metric(metrics, 'maxDrawdownPct', 'max_drawdown_pct');

    const weakProfitability = profitFactor !== null && profitFactor < 1.2;
    const negativeReturn = totalReturnPct !== null && totalReturnPct <= 0;
    const insufficientSample = totalTrades !== null && totalTrades < 30;
    const excessiveDrawdown = maxDrawdownPct !== null && Math.abs(maxDrawdownPct) > 25;

    // Rotate entry families in response to the actual failure profile instead
    // of repeating a fixed generation/index sequence.
    const feedbackShift =
      (weakProfitability ? 1 : 0) +
      (negativeReturn ? 1 : 0) +
      (insufficientSample ? 2 : 0);
    const ruleVariant = (generation + index - 1 + feedbackShift) % 3;

    // High drawdown selects the most conservative risk profile. Sparse trades
    // get a less restrictive holding/risk configuration; this is still tested.
    const riskVariant = excessiveDrawdown
      ? 0
      : insufficientSample
        ? 3
        : weakProfitability || negativeReturn
          ? 1 + ((generation + index) % 2)
          : (generation * 2 + index - 1) % 5;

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

    const stopLossPct = [0.01, 0.012, 0.015, 0.018, 0.02][riskVariant];
    const takeProfitPct = [0.02, 0.024, 0.03, 0.036, 0.04][riskVariant];
    const feedbackSummary = parent
      ? `이전 후보 ${parent.id}의 TRAIN 지표(PF ${profitFactor?.toFixed(2) ?? 'N/A'}, 거래 ${totalTrades ?? 'N/A'}, 수익률 ${totalReturnPct?.toFixed(2) ?? 'N/A'}%, MDD ${maxDrawdownPct?.toFixed(2) ?? 'N/A'}%)를 반영해 진입 규칙 ${ruleVariant + 1}형과 위험 설정 ${riskVariant + 1}형으로 변경했다.`
      : '초기 레짐 탐색 후보이며 이전 세대 피드백은 없다.';

    const strategy: StrategySpec = {
      specVersion: 1,
      name: `ADAPT-G${generation}-${target.trend}-${target.volatility}-R${riskVariant + 1}-S${ruleVariant + 1}`,
      description: `TRAIN 실패 지표를 반영한 ${target.trend}/${target.volatility} 레짐 적응형 후보. 규칙 ${ruleVariant + 1}, 위험 ${riskVariant + 1}.`,
      instrument: 'BTC-USDT',
      timeframe,
      direction,
      strategyType,
      hypothesis: `${target.trend === 'UPTREND'
        ? '상승 레짐에서 이동평균 구조 또는 모멘텀 회복을 이용해 추세 방향 진입을 탐색한다.'
        : target.trend === 'DOWNTREND'
          ? '하락 레짐에서 이동평균 하방 구조 또는 음의 모멘텀을 이용해 하락 방향 진입을 탐색한다.'
          : '횡보 레짐에서 RSI 과매수·과매도와 평균 이격을 이용한 회귀 진입을 탐색한다.'} ${feedbackSummary}`,
      targetRegime: target,
      entry: buildEntry(target.trend, ruleVariant),
      exit: {
        stopLossPct,
        takeProfitPct,
        exitOnOppositeSignal: true,
        maxHoldingBars: [24, 30, 36, 48, 60][riskVariant],
      },
      risk: {
        positionSizePct: [5, 8, 10, 12, 15][riskVariant],
      },
    };

    return {
      ...(parent ? { parentIndex: parentIndex + 1 } : {}),
      strategy,
    };
  });
}
