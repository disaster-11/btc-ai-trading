import { REGIME_CLASSIFIER_VERSION } from './regime-classifier-version';

export const REGIME_CLASSIFIER_MARKER = `classifier-version:${REGIME_CLASSIFIER_VERSION}`;
export const STRATEGY_EVALUATION_CONFIG_VERSION = 'btc-strategy-evaluation-v2';

export const STRATEGY_BACKTEST_CONFIG = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0.02,
  entryCooldownBars: 4,
  applyTargetRegimeFilter: true,
} as const;

export const STRATEGY_EVALUATION_THRESHOLDS = {
  minimumTrades: 30,
  maximumDrawdownPct: 25,
  minimumProfitFactor: 1.2,
  minimumReturnPctExclusive: 0,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createStrategyEvaluationConfig(
  metadata: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...STRATEGY_BACKTEST_CONFIG,
    evaluationConfigVersion: STRATEGY_EVALUATION_CONFIG_VERSION,
    regimeClassifierVersion: REGIME_CLASSIFIER_VERSION,
    ...STRATEGY_EVALUATION_THRESHOLDS,
    ...metadata,
  };
}

export function isCurrentStrategyEvaluationConfig(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.evaluationConfigVersion === STRATEGY_EVALUATION_CONFIG_VERSION &&
    value.regimeClassifierVersion === REGIME_CLASSIFIER_VERSION &&
    value.initialCapital === STRATEGY_BACKTEST_CONFIG.initialCapital &&
    value.feeRatePct === STRATEGY_BACKTEST_CONFIG.feeRatePct &&
    value.slippagePct === STRATEGY_BACKTEST_CONFIG.slippagePct &&
    value.entryCooldownBars === STRATEGY_BACKTEST_CONFIG.entryCooldownBars &&
    value.applyTargetRegimeFilter === STRATEGY_BACKTEST_CONFIG.applyTargetRegimeFilter &&
    value.minimumTrades === STRATEGY_EVALUATION_THRESHOLDS.minimumTrades &&
    value.maximumDrawdownPct === STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct &&
    value.minimumProfitFactor === STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor &&
    value.minimumReturnPctExclusive === STRATEGY_EVALUATION_THRESHOLDS.minimumReturnPctExclusive;
}
