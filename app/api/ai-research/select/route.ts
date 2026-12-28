
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '@/lib/db';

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
  total_return_pct: number | string | null;
  max_drawdown_pct: number | string | null;
  profit_factor: number | string | null;
  total_trades: number | string | null;
  passed: boolean;
  metrics: Record<string, unknown> | null;
};

function toNumber(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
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
        e.total_return_pct,
        e.max_drawdown_pct,
        e.profit_factor,
        e.total_trades,
        e.passed,
        e.metrics
      FROM ai_strategy_candidates c
      INNER JOIN ai_strategy_evaluations e
        ON e.candidate_id = c.id
      WHERE c.cycle_id = ${cycleId}
        AND c.status = 'PASSED'
        AND e.evaluation_stage = 'OUT_OF_SAMPLE'
        AND e.dataset_role = 'TEST'
        AND e.passed = TRUE
      ORDER BY
        e.profit_factor DESC NULLS LAST,
        e.total_return_pct DESC NULLS LAST,
        e.max_drawdown_pct ASC NULLS LAST,
        e.total_trades DESC NULLS LAST
    ` as TestEvaluation[];

    const qualified = rows.filter((row) => {
      const trades = toNumber(row.total_trades);
      const profitFactor = toNumber(row.profit_factor);
      const drawdown = toNumber(row.max_drawdown_pct);
      const totalReturn = toNumber(row.total_return_pct);

      return (
        row.passed === true &&
        trades >= MIN_TRADES &&
        profitFactor >= MIN_PROFIT_FACTOR &&
        drawdown <= MAX_DRAWDOWN_PCT &&
        totalReturn > MIN_RETURN_PCT
      );
    });

    if (qualified.length === 0) {
      return NextResponse.json({
        status: 'WAIT',
        message:
          '독립 TEST 데이터에서 선정 기준을 통과한 전략이 없습니다. 현재는 거래하지 않는 것이 적절합니다.',
        selectedStrategy: null,
        qualifiedCount: 0,
        evaluatedCount: rows.length,
        criteria: {
          minimumTrades: MIN_TRADES,
          minimumProfitFactor: MIN_PROFIT_FACTOR,
          maximumDrawdownPct: MAX_DRAWDOWN_PCT,
          minimumReturnPct: MIN_RETURN_PCT,
        },
      });
    }

    const best = qualified[0];

    return NextResponse.json({
      status: 'SELECTED',
      message:
        '독립 TEST 기준을 통과한 전략 중 평가 순위가 가장 높은 전략입니다. 실거래 적합성이 검증되었다는 뜻은 아닙니다.',
      selectedStrategy: {
        candidateId: best.candidate_id,
        strategyName: best.strategy_name,
        strategyType: best.strategy_type,
        totalReturnPct: toNumber(best.total_return_pct),
        maxDrawdownPct: toNumber(best.max_drawdown_pct),
        profitFactor: toNumber(best.profit_factor),
        totalTrades: toNumber(best.total_trades),
        metrics: best.metrics,
      },
      qualifiedCount: qualified.length,
      evaluatedCount: rows.length,
      criteria: {
        minimumTrades: MIN_TRADES,
        minimumProfitFactor: MIN_PROFIT_FACTOR,
        maximumDrawdownPct: MAX_DRAWDOWN_PCT,
        minimumReturnPct: MIN_RETURN_PCT,
      },
    });
  } catch (error) {
    console.error('AI research strategy selection error:', error);

    return NextResponse.json(
      {
        error: '최종 전략 선정 중 오류가 발생했습니다.',
      },
      { status: 500 }
    );
  }
}
