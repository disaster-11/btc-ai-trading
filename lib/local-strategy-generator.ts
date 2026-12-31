import type {
  StrategyCondition,
  StrategyField,
  StrategyOperand,
  StrategySpec,
  StrategyEntryRules,
} from './strategy-spec';

type ParentFeedback = {
  id: string;
  trainMetrics: Record<string, unknown>;
};

type LocalCandidateInput = {
  timeframe: StrategySpec['timeframe'];
  generation: number;
  targets: ConcreteRegimeTarget[];
  parents: ParentFeedback[];
  reviewGuidance?: string[];
};

type Condition = StrategyCondition;
type Trend = 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
type ConcreteRegimeTarget = { trend: Trend; volatility: 'HIGH' | 'NORMAL' };
type EntryFamily =
  | 'TREND_CONTINUATION'
  | 'PULLBACK_REVERSAL'
  | 'BREAKOUT'
  | 'MOMENTUM'
  | 'VOLUME_CONFIRMATION'
  | 'LONG_TREND_FILTER'
  | 'RANGE_MEAN_REVERSION';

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

function getEntryFamily(trend: Trend, familyIndex: number): EntryFamily {
  if (trend === 'SIDEWAYS') return 'RANGE_MEAN_REVERSION';
  const families: EntryFamily[] = [
    'TREND_CONTINUATION',
    'PULLBACK_REVERSAL',
    'BREAKOUT',
    'MOMENTUM',
    'VOLUME_CONFIRMATION',
    'LONG_TREND_FILTER',
  ];
  return families[familyIndex % families.length];
}

function buildDirectionalConditions(
  trend: 'UPTREND' | 'DOWNTREND',
  family: EntryFamily,
  variant: number,
): StrategyCondition[] {
  const bullish = trend === 'UPTREND';
  const compare = (left: StrategyOperand, operator: 'GT' | 'LT' | 'GTE' | 'LTE', right: StrategyOperand) =>
    condition(left, operator, right);
  const directional = (positive: StrategyField, negative: StrategyField, positiveOp: 'GT' | 'LT' = 'GT') =>
    compare(field(positive), positiveOp, field(negative));

  switch (family) {
    case 'TREND_CONTINUATION':
      return bullish
        ? [directional('close', 'ema_20'), directional('ema_20', 'ema_50')]
        : [directional('close', 'ema_20', 'LT'), directional('ema_20', 'ema_50', 'LT')];
    case 'PULLBACK_REVERSAL':
      return bullish
        ? [
            compare(field('low'), 'LTE', field('ema_20')),
            compare(field('close'), 'GT', field('ema_20')),
            compare(field('rsi_14'), 'GTE', number(42 + variant * 3)),
          ]
        : [
            compare(field('high'), 'GTE', field('ema_20')),
            compare(field('close'), 'LT', field('ema_20')),
            compare(field('rsi_14'), 'LTE', number(58 - variant * 3)),
          ];
    case 'BREAKOUT':
      return bullish
        ? [
            condition(field('close'), 'CROSS_ABOVE', field('ema_20')),
            compare(field('close'), 'GT', field('ema_50')),
            compare(field('return_3'), 'GT', number(0.002 + variant * 0.001)),
          ]
        : [
            condition(field('close'), 'CROSS_BELOW', field('ema_20')),
            compare(field('close'), 'LT', field('ema_50')),
            compare(field('return_3'), 'LT', number(-0.002 - variant * 0.001)),
          ];
    case 'MOMENTUM':
      return bullish
        ? [
            compare(field('macd_histogram'), 'GT', number(0)),
            compare(field('return_6'), 'GT', number(0.003 + variant * 0.002)),
            compare(field('rsi_14'), 'GTE', number(48)),
          ]
        : [
            compare(field('macd_histogram'), 'LT', number(0)),
            compare(field('return_6'), 'LT', number(-0.003 - variant * 0.002)),
            compare(field('rsi_14'), 'LTE', number(52)),
          ];
    case 'VOLUME_CONFIRMATION':
      return bullish
        ? [
            compare(field('close'), 'GT', field('ema_20')),
            compare(field('volume'), 'GT', field('volume_sma_20')),
            compare(field('macd_histogram'), 'GT', number(0)),
          ]
        : [
            compare(field('close'), 'LT', field('ema_20')),
            compare(field('volume'), 'GT', field('volume_sma_20')),
            compare(field('macd_histogram'), 'LT', number(0)),
          ];
    case 'LONG_TREND_FILTER':
      return bullish
        ? [
            compare(field('ema_50'), 'GT', field('ema_200')),
            compare(field('close'), 'GT', field('ema_20')),
            compare(field('rsi_14'), 'GTE', number(45 + variant * 2)),
          ]
        : [
            compare(field('ema_50'), 'LT', field('ema_200')),
            compare(field('close'), 'LT', field('ema_20')),
            compare(field('rsi_14'), 'LTE', number(55 - variant * 2)),
          ];
    default:
      return [];
  }
}

function buildSidewaysEntry(variant: number): StrategyEntryRules {
  const longThreshold = [28, 32, 36, 30, 34, 38][variant % 6];
  const shortThreshold = [72, 68, 64, 70, 66, 62][variant % 6];
  const longConditions: StrategyCondition[][] = [
    [condition(field('rsi_14'), 'LTE', number(longThreshold)), condition(field('close'), 'LT', field('ema_20'))],
    [condition(field('rsi_14'), 'LTE', number(longThreshold)), condition(field('return_3'), 'LT', number(-0.006))],
    [condition(field('close'), 'LT', field('ema_50')), condition(field('macd_histogram'), 'CROSS_ABOVE', number(0))],
    [condition(field('rsi_14'), 'LTE', number(longThreshold)), condition(field('macd_histogram'), 'CROSS_ABOVE', number(0))],
    [condition(field('return_6'), 'LT', number(-0.012)), condition(field('rsi_14'), 'LTE', number(longThreshold + 3))],
    [condition(field('close'), 'LT', field('ema_20')), condition(field('macd'), 'GT', field('macd_signal')), condition(field('rsi_14'), 'LTE', number(42))],
  ];
  const shortConditions: StrategyCondition[][] = [
    [condition(field('rsi_14'), 'GTE', number(shortThreshold)), condition(field('close'), 'GT', field('ema_20'))],
    [condition(field('rsi_14'), 'GTE', number(shortThreshold)), condition(field('return_3'), 'GT', number(0.006))],
    [condition(field('close'), 'GT', field('ema_50')), condition(field('macd_histogram'), 'CROSS_BELOW', number(0))],
    [condition(field('rsi_14'), 'GTE', number(shortThreshold)), condition(field('macd_histogram'), 'CROSS_BELOW', number(0))],
    [condition(field('return_6'), 'GT', number(0.012)), condition(field('rsi_14'), 'GTE', number(shortThreshold - 3))],
    [condition(field('close'), 'GT', field('ema_20')), condition(field('macd'), 'LT', field('macd_signal')), condition(field('rsi_14'), 'GTE', number(58))],
  ];

  const sideIndex = variant % 6;
  return {
    long: { logic: 'ALL', conditions: longConditions[sideIndex] },
    short: { logic: 'ALL', conditions: shortConditions[sideIndex] },
  };
}

function buildEntry(
  trend: Trend,
  family: EntryFamily,
  variant: number,
): StrategyEntryRules {
  if (trend === 'SIDEWAYS') return buildSidewaysEntry(variant);
  const conditions = buildDirectionalConditions(trend, family, variant);
  return trend === 'UPTREND'
    ? { long: { logic: 'ALL', conditions } }
    : { short: { logic: 'ALL', conditions } };
}

function getFeedback(metrics: Record<string, unknown>) {
  const profitFactor = metric(metrics, 'profitFactor', 'profit_factor');
  const totalReturnPct = metric(metrics, 'totalReturnPct', 'total_return_pct');
  const totalTrades = metric(metrics, 'totalTrades', 'total_trades', 'tradeCount');
  const maxDrawdownPct = metric(metrics, 'maxDrawdownPct', 'max_drawdown_pct');

  const weakProfitability = profitFactor !== null && profitFactor < 1.2;
  const negativeReturn = totalReturnPct !== null && totalReturnPct <= 0;
  const insufficientSample = totalTrades !== null && totalTrades < 30;
  const excessiveTrading = totalTrades !== null && totalTrades > 500;
  const excessiveDrawdown = maxDrawdownPct !== null && Math.abs(maxDrawdownPct) > 25;

  return {
    profitFactor,
    totalReturnPct,
    totalTrades,
    maxDrawdownPct,
    weakProfitability,
    negativeReturn,
    insufficientSample,
    excessiveTrading,
    excessiveDrawdown,
  };
}

/**
 * Deterministic multi-family strategy exploration.
 *
 * Each candidate uses a distinct entry hypothesis (trend continuation,
 * pullback, breakout, momentum, volume confirmation, or long-trend filtering).
 * Sideways candidates use separate mean-reversion variants. TRAIN feedback
 * changes the next family's rotation and risk profile; it never changes
 * evaluation thresholds or bypasses VALIDATION/independent TEST.
 */
export function buildLocalStrategyCandidates(input: LocalCandidateInput): Array<{
  parentIndex?: number;
  strategy: StrategySpec;
}> {
  const { timeframe, generation, targets, parents, reviewGuidance = [] } = input;
  const reviewText = reviewGuidance.join(' ').toLowerCase();
  const reviewShift =
    (/(과다 거래|거래 빈도|수수료|거래 비용|overtrading|fees)/i.test(reviewText) ? 2 : 0) +
    (/(추세 확인|추세 필터|trend confirmation)/i.test(reviewText) ? 1 : 0);

  return targets.map((target, index) => {
    const parentIndex = parents.length > 0 ? index % parents.length : -1;
    const parent = parentIndex >= 0 ? parents[parentIndex] : null;
    const feedback = getFeedback(parent?.trainMetrics ?? {});

    const feedbackShift =
      (feedback.weakProfitability ? 1 : 0) +
      (feedback.negativeReturn ? 2 : 0) +
      (feedback.insufficientSample ? 2 : 0) +
      (feedback.excessiveTrading ? 3 : 0) +
      (feedback.excessiveDrawdown ? 1 : 0);

    const familyIndex = (generation - 1 + index + feedbackShift + reviewShift) % 6;
    const family = getEntryFamily(target.trend, familyIndex);
    const parameterVariant = (generation * 2 + index + feedbackShift) % 6;

    const riskVariant = feedback.excessiveDrawdown
      ? 0
      : feedback.excessiveTrading || feedback.weakProfitability
        ? 1
        : feedback.insufficientSample
          ? 3
          : (generation + index) % 5;

    const direction: StrategySpec['direction'] =
      target.trend === 'UPTREND'
        ? 'LONG_ONLY'
        : target.trend === 'DOWNTREND'
          ? 'SHORT_ONLY'
          : 'BOTH';

    const strategyType: StrategySpec['strategyType'] =
      target.trend === 'SIDEWAYS'
        ? 'MEAN_REVERSION'
        : family === 'MOMENTUM'
          ? 'MOMENTUM'
          : family === 'VOLUME_CONFIRMATION'
            ? 'VOLUME'
            : family === 'BREAKOUT' || family === 'PULLBACK_REVERSAL'
              ? 'PRICE_ACTION'
              : 'TREND_FOLLOWING';

    const maxHoldingBars = [24, 30, 36, 48, 60][riskVariant];
    const highVolatility = target.volatility === 'HIGH';
    const volatilityRiskMultiplier = highVolatility ? 0.7 : 1;
    const volatilityRangeMultiplier = highVolatility ? 1.25 : 1;
    const positionSizePct = Math.max(1, [5, 8, 10, 12, 15][riskVariant] * volatilityRiskMultiplier);
    const stopLossPct = Math.min(0.2, [0.01, 0.012, 0.015, 0.018, 0.02][riskVariant] * volatilityRangeMultiplier);
    const takeProfitPct = Math.min(0.2, [0.02, 0.024, 0.03, 0.036, 0.04][riskVariant] * volatilityRangeMultiplier);

    const feedbackSummary = parent
      ? `이전 후보 ${parent.id}의 TRAIN 지표(PF ${feedback.profitFactor?.toFixed(2) ?? 'N/A'}, 거래 ${feedback.totalTrades ?? 'N/A'}, 수익률 ${feedback.totalReturnPct?.toFixed(2) ?? 'N/A'}%, MDD ${feedback.maxDrawdownPct?.toFixed(2) ?? 'N/A'}%)를 반영했다. 과다 거래·수익성·낙폭 문제와 이전 세대 리뷰를 다음 탐색 가족 및 위험 설정에 반영했다.`
      : '초기 레짐 탐색 후보이며 이전 세대 피드백은 없다.';

    const trendDescription =
      target.trend === 'UPTREND'
        ? '상승 레짐'
        : target.trend === 'DOWNTREND'
          ? '하락 레짐'
          : '횡보 레짐';

    const familyDescription =
      family === 'TREND_CONTINUATION'
        ? '추세 지속'
        : family === 'PULLBACK_REVERSAL'
          ? '추세 내 눌림목 반전'
          : family === 'BREAKOUT'
            ? '가격 돌파'
            : family === 'MOMENTUM'
              ? '모멘텀 확인'
              : family === 'VOLUME_CONFIRMATION'
                ? '거래량 확인'
                : family === 'LONG_TREND_FILTER'
                  ? '장기 추세 필터'
                  : '평균 회귀';

    const strategy: StrategySpec = {
      specVersion: 1,
      name: `REGIME-G${generation}-${target.trend}-${target.volatility}-${family}-R${riskVariant + 1}`,
      description: `${trendDescription}/${target.volatility} 변동성 레짐에서 ${familyDescription} 가설을 검증하는 독립 후보.`,
      instrument: 'BTC-USDT',
      timeframe,
      direction,
      strategyType,
      hypothesis: `${trendDescription}에서 ${familyDescription} 진입 원리가 수수료와 슬리피지를 차감한 뒤에도 우위를 갖는지 검증한다. ${feedbackSummary}`,
      targetRegime: target,
      entry: buildEntry(target.trend, family, parameterVariant),
      exit: {
        stopLossPct,
        takeProfitPct,
        exitOnOppositeSignal: true,
        maxHoldingBars,
      },
      risk: { positionSizePct },
    };

    return {
      ...(parent ? { parentIndex: parentIndex + 1 } : {}),
      strategy,
    };
  });
}
