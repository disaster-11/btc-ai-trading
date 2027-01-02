import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '@/lib/db';
import { REGIME_CLASSIFIER_VERSION } from '../../../../lib/regime-classifier-version';
import { STRATEGY_EVALUATION_CONFIG_VERSION, isCurrentStrategyEvaluationConfig } from '../../../../lib/strategy-evaluation-config';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const dynamic = 'force-dynamic';

const MIN_TRADES = 30;
const MIN_PROFIT_FACTOR = 1.2;
const MAX_DRAWDOWN_PCT = 25;
const MIN_RETURN_PCT = 0;

type TestEvaluation = {
  candidate_id: number;
  strategy_name: string;
  strategy_type: string;
  candidate_status: string;
  parameters: Record<string, unknown> | null;
  test_evaluation_id: number | string | null;
  total_return_pct: number | string | null;
  max_drawdown_pct: number | string | null;
  profit_factor: number | string | null;
  total_trades: number | string | null;
  passed: boolean | null;
  rejection_reason: string | null;
  metrics: Record<string, unknown> | null;
  evaluation_config: unknown;
};

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function qualifies(row: TestEvaluation): boolean {
  const trades = toNullableNumber(row.total_trades);
  const profitFactor = toNullableNumber(row.profit_factor);
  const drawdown = toNullableNumber(row.max_drawdown_pct);
  const totalReturn = toNullableNumber(row.total_return_pct);

  return (row.candidate_status === 'PASSED' || row.candidate_status === 'AWAITING_FUTURE_TEST') && row.passed === true && isCurrentStrategyEvaluationConfig(row.evaluation_config) &&
    trades !== null && trades >= MIN_TRADES &&
    profitFactor !== null && profitFactor >= MIN_PROFIT_FACTOR &&
    drawdown !== null && drawdown <= MAX_DRAWDOWN_PCT &&
    totalReturn !== null && totalReturn > MIN_RETURN_PCT;
}

function presentResult(row: TestEvaluation) {
  const hasTest = row.test_evaluation_id !== null && isCurrentStrategyEvaluationConfig(row.evaluation_config);
  return {
    candidateId: row.candidate_id,
    strategyName: row.strategy_name,
    strategyType: row.strategy_type,
    candidateStatus: row.candidate_status,
    targetRegime: row.parameters && typeof row.parameters.targetRegime === 'object' ? row.parameters.targetRegime : null,
    allMarketMetrics: row.metrics && typeof row.metrics.allMarketMetrics === 'object' ? row.metrics.allMarketMetrics : null,
    testStatus: !hasTest ? 'NOT_TESTED' : qualifies(row) ? 'PASSED' : 'REJECTED',
    totalReturnPct: hasTest ? toNullableNumber(row.total_return_pct) : null,
    maxDrawdownPct: hasTest ? toNullableNumber(row.max_drawdown_pct) : null,
    profitFactor: hasTest ? toNullableNumber(row.profit_factor) : null,
    totalTrades: hasTest ? toNullableNumber(row.total_trades) : null,
    passed: hasTest ? row.passed : null,
    rejectionReason: hasTest ? row.rejection_reason : null,
    metrics: hasTest ? row.metrics : null,
  };
}

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const cycleId = Number(request.nextUrl.searchParams.get('cycleId'));

    if (!Number.isInteger(cycleId) || cycleId <= 0) {
      return NextResponse.json(
        { error: '올바른 cycleId가 필요합니다.' },
        { status: 400 }
      );
    }

    const sql = getDatabase();
    const rows = await sql`
      SELECT
        c.id AS candidate_id,
        c.strategy_name,
        c.strategy_type,
        c.status AS candidate_status,
        c.parameters,
        e.id AS test_evaluation_id,
        e.total_return_pct,
        e.max_drawdown_pct,
        e.profit_factor,
        e.total_trades,
        e.passed,
        e.rejection_reason,
        e.metrics
      FROM ai_strategy_candidates c
      LEFT JOIN LATERAL (
        SELECT
          id,
          total_return_pct,
          max_drawdown_pct,
          profit_factor,
          total_trades,
          passed,
          rejection_reason,
          metrics,
          evaluation_config
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id
          AND dataset_role = 'TEST'
          AND (
            evaluation_stage = 'OUT_OF_SAMPLE'
            OR (
              evaluation_stage = 'FUTURE_LOCKBOX_TEST'
              AND EXISTS (
                SELECT 1
                FROM ai_research_lockbox_candidates lc
                INNER JOIN ai_research_lockboxes lb ON lb.id = lc.lockbox_id
                WHERE lc.evaluation_id = ai_strategy_evaluations.id
                  AND lc.status = 'COMPLETED'
                  AND lb.status = 'COMPLETED'
              )
            )
          )
          AND evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
          AND evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) e ON TRUE
      WHERE c.cycle_id = ${cycleId}
      ORDER BY c.id ASC
    ` as TestEvaluation[];

    const tested = rows.filter((row) => row.test_evaluation_id !== null && isCurrentStrategyEvaluationConfig(row.evaluation_config));
    const qualified = tested.filter(qualifies).sort((a, b) => {
      const pfDifference = (toNullableNumber(b.profit_factor) ?? -1) -
        (toNullableNumber(a.profit_factor) ?? -1);
      if (pfDifference !== 0) return pfDifference;
      const returnDifference = (toNullableNumber(b.total_return_pct) ?? -Infinity) -
        (toNullableNumber(a.total_return_pct) ?? -Infinity);
      if (returnDifference !== 0) return returnDifference;
      return (toNullableNumber(a.max_drawdown_pct) ?? Infinity) -
        (toNullableNumber(b.max_drawdown_pct) ?? Infinity);
    });

    const summary = {
      candidateCount: rows.length,
      testedCount: tested.length,
      passedCount: qualified.length,
      rejectedCount: tested.length - qualified.length,
      pendingCount: rows.length - tested.length,
    };
    const criteria = {
      minimumTrades: MIN_TRADES,
      minimumProfitFactor: MIN_PROFIT_FACTOR,
      maximumDrawdownPct: MAX_DRAWDOWN_PCT,
      minimumReturnPctExclusive: MIN_RETURN_PCT,
    };
    const testResults = rows.map(presentResult);

    if (qualified.length === 0) {
      return NextResponse.json({
        status: 'WAIT',
        message: tested.length === 0
          ? '아직 독립 TEST 결과가 없습니다. TEST 평가를 먼저 완료해 주세요.'
          : '독립 TEST 기준을 통과한 전략이 없습니다. 현재는 최종 전략을 선정하지 않고 거래하지 않는 것이 적절합니다.',
        selectedStrategy: null,
        summary,
        criteria,
        testResults,
      });
    }

    const best = qualified[0];
    return NextResponse.json({
      status: 'SELECTED',
      message: '독립 TEST 기준을 통과한 전략 중 평가 순위가 가장 높은 후보입니다. 이는 실거래 적합성이 검증되었다는 뜻은 아닙니다.',
      selectedStrategy: presentResult(best),
      summary,
      criteria,
      testResults,
    });
  } catch (error) {
    console.error('AI research strategy selection error:', error);
    return NextResponse.json(
      { error: '최종 전략 선정 중 오류가 발생했습니다.' },
      { status: 500 }
    );
  }
}
