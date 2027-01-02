import { STRATEGY_EVALUATION_THRESHOLDS } from './strategy-evaluation-config';

export type StrategyEvaluationMetrics = {
  totalReturnPct: number | null;
  maxDrawdownPct: number | null;
  winRate: number | null;
  profitFactor: number | null;
  totalTrades: number | null;
  totalFees: number | null;
  slippageCost: number | null;
  rawResult?: Record<string, unknown>;
  allMarketMetrics?: {
    totalReturnPct: number;
    maxDrawdownPct: number;
    totalTrades: number;
    profitFactor: number | null;
    entryRegimeBreakdown: Array<Record<string, unknown>>;
  };
};

export type StrategyEvaluationOutcome = {
  passed: boolean;
  rejectionReason: string | null;
  metrics: StrategyEvaluationMetrics;
};

function getMetric(result: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = result[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * One authoritative threshold evaluator shared by TRAIN, VALIDATION and
 * legacy TEST. Stage-specific orchestration may differ, but metric parsing
 * and acceptance criteria must never drift between routes.
 */
export function evaluateStrategyMetrics(
  result: Record<string, unknown>,
): StrategyEvaluationOutcome {
  const totalReturnPct = getMetric(result, ['totalReturnPct', 'total_return_pct']);
  const maxDrawdownPct = getMetric(result, ['maxDrawdownPct', 'max_drawdown_pct']);
  const winRate = getMetric(result, ['winRate', 'winRatePct', 'win_rate']);
  const profitFactor = getMetric(result, ['profitFactor', 'profit_factor']);
  const totalTrades = getMetric(result, ['totalTrades', 'tradeCount', 'total_trades']);
  const totalFees = getMetric(result, ['totalFees', 'total_fees']);
  const slippageCost = getMetric(result, [
    'totalSlippageCost', 'slippageCost', 'slippage_cost', 'total_slippage_cost',
  ]);

  const metrics: StrategyEvaluationMetrics = {
    totalReturnPct,
    maxDrawdownPct,
    winRate,
    profitFactor,
    totalTrades,
    totalFees,
    slippageCost,
    rawResult: result,
  };

  const failures: string[] = [];
  const thresholds = STRATEGY_EVALUATION_THRESHOLDS;

  if (totalReturnPct === null) failures.push('총수익률을 확인할 수 없습니다.');
  if (maxDrawdownPct === null) failures.push('최대 낙폭을 확인할 수 없습니다.');
  if (profitFactor === null) failures.push('Profit Factor를 확인할 수 없습니다.');

  if (totalTrades === null || totalTrades < thresholds.minimumTrades) {
    failures.push(`거래 표본이 ${thresholds.minimumTrades}회 미만입니다.`);
  }
  if (maxDrawdownPct !== null && Math.abs(maxDrawdownPct) > thresholds.maximumDrawdownPct) {
    failures.push(`최대 낙폭이 ${thresholds.maximumDrawdownPct}%를 초과했습니다.`);
  }
  if (profitFactor !== null && profitFactor < thresholds.minimumProfitFactor) {
    failures.push(`Profit Factor가 ${thresholds.minimumProfitFactor} 미만입니다.`);
  }
  if (totalReturnPct !== null && totalReturnPct <= thresholds.minimumReturnPctExclusive) {
    failures.push(`총수익률이 ${thresholds.minimumReturnPctExclusive} 이하입니다.`);
  }

  return {
    passed: failures.length === 0,
    rejectionReason: failures.length > 0 ? failures.join(' ') : null,
    metrics,
  };
}
