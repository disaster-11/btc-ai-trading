
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { isCurrentStrategyEvaluationConfig } from '../../../../lib/strategy-evaluation-config';

import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(data, { status });
}

function parsePositiveId(value: string | null): string | null {
  if (!value || !/^[1-9]\d*$/.test(value)) {
    return null;
  }

  const numberValue = Number(value);

  if (!Number.isSafeInteger(numberValue)) {
    return null;
  }

  return value;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const numberValue = Number(value);

  return Number.isFinite(numberValue) ? numberValue : null;
}

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const cycleId = parsePositiveId(
      request.nextUrl.searchParams.get('cycleId'),
    );

    if (!cycleId) {
      return jsonResponse(
        {
          success: false,
          error: '올바른 cycleId가 필요합니다.',
        },
        400,
      );
    }

    const sql = getDatabase();

    const cycles = await sql`
      SELECT
        id,
        cycle_name,
        instrument,
        timeframe,
        status,
        total_candidates AS candidate_count,
        completed_candidates
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: '연구 사이클을 찾을 수 없습니다.',
        },
        404,
      );
    }

    const cycle = cycles[0];

    const rows = await sql`
      SELECT
        c.id AS candidate_id,
        c.strategy_name,
        c.strategy_type,
        c.hypothesis,
        c.status AS candidate_status,
        c.rejection_reason AS candidate_rejection_reason,

        e.evaluation_stage,
        e.dataset_role,
        e.start_time,
        e.end_time,
        e.total_return_pct,
        e.max_drawdown_pct,
        e.win_rate,
        e.profit_factor,
        e.total_trades,
        e.total_fees,
        e.slippage_cost,
        e.passed AS evaluation_passed,
        e.rejection_reason AS evaluation_rejection_reason,
        e.metrics,
        e.evaluation_config,
        e.created_at AS evaluated_at

      FROM ai_strategy_candidates c

      LEFT JOIN ai_strategy_evaluations e
        ON e.candidate_id = c.id

      WHERE c.cycle_id = ${cycleId}

      ORDER BY
        c.id ASC,
        CASE
          WHEN e.dataset_role = 'TRAIN' THEN 1
          WHEN e.dataset_role = 'VALIDATION' THEN 2
          WHEN e.dataset_role = 'TEST' THEN 3
          ELSE 4
        END ASC,
        e.created_at ASC
    `;

    const candidateMap = new Map<
      string,
      {
        candidateId: string;
        strategyName: string;
        strategyType: string;
        hypothesis: string | null;
        status: string;
        rejectionReason: string | null;
        evaluations: Array<Record<string, unknown>>;
      }
    >();

    for (const row of rows) {
      const candidateId = String(row.candidate_id);

      if (!candidateMap.has(candidateId)) {
        candidateMap.set(candidateId, {
          candidateId,
          strategyName: String(row.strategy_name),
          strategyType: String(row.strategy_type),
          hypothesis:
            typeof row.hypothesis === 'string'
              ? row.hypothesis
              : null,
          status: String(row.candidate_status),
          rejectionReason:
            typeof row.candidate_rejection_reason === 'string'
              ? row.candidate_rejection_reason
              : null,
          evaluations: [],
        });
      }

      if (
        row.dataset_role === null ||
        row.dataset_role === undefined
      ) {
        continue;
      }

      const candidate = candidateMap.get(candidateId);

      if (!candidate) {
        continue;
      }

      candidate.evaluations.push({
        evaluationStage: row.evaluation_stage,
        datasetRole: row.dataset_role,
        startTime: row.start_time,
        endTime: row.end_time,

        metrics: {
          totalReturnPct: toNullableNumber(
            row.total_return_pct,
          ),

          maxDrawdownPct: toNullableNumber(
            row.max_drawdown_pct,
          ),

          winRate: toNullableNumber(
            row.win_rate,
          ),

          profitFactor: toNullableNumber(
            row.profit_factor,
          ),

          totalTrades: toNullableNumber(
            row.total_trades,
          ),

          totalFees: toNullableNumber(
            row.total_fees,
          ),

          slippageCost: toNullableNumber(
            row.slippage_cost,
          ),
        },

        passed: row.evaluation_passed,
        rejectionReason: row.evaluation_rejection_reason,
        rawMetrics: row.metrics,
        evaluationConfig: row.evaluation_config,
        isCurrentConfig: isCurrentStrategyEvaluationConfig(row.evaluation_config),
        evaluatedAt: row.evaluated_at,
      });
    }

    const candidates = Array.from(candidateMap.values());

    const passedCount = candidates.filter(
      (candidate) => candidate.status === 'PASSED' && candidate.evaluations.some(
        (evaluation) => evaluation.datasetRole === 'TEST' && evaluation.isCurrentConfig === true && evaluation.passed === true,
      ),
    ).length;

    const rejectedCount = candidates.filter(
      (candidate) => candidate.status === 'REJECTED' || candidate.evaluations.some(
        (evaluation) => evaluation.datasetRole === 'TEST' && evaluation.isCurrentConfig === true && evaluation.passed === false,
      ),
    ).length;

    const pendingCount = candidates.length - passedCount - rejectedCount;

    const testEvaluationCount = candidates.reduce(
      (total, candidate) =>
        total +
        candidate.evaluations.filter(
          (evaluation) => evaluation.datasetRole === 'TEST' && isCurrentStrategyEvaluationConfig(evaluation.evaluationConfig),
        ).length,
      0,
    );

    const testPassedCount = candidates.filter(
      (candidate) =>
        candidate.evaluations.some(
          (evaluation) =>
            evaluation.datasetRole === 'TEST' &&
            isCurrentStrategyEvaluationConfig(evaluation.evaluationConfig) &&
            evaluation.passed === true,
        ),
    ).length;

    return jsonResponse({
      success: true,
      message: '전략 비교 데이터를 불러왔습니다.',

      cycle: {
        id: String(cycle.id),
        name: cycle.cycle_name,
        instrument: cycle.instrument,
        timeframe: cycle.timeframe,
        status: cycle.status,
        candidateCount: Number(cycle.candidate_count ?? 0),
        completedCandidates: Number(
          cycle.completed_candidates ?? 0,
        ),
      },

      summary: {
        totalCandidates: candidates.length,
        passed: passedCount,
        rejected: rejectedCount,
        pending: pendingCount,
        testEvaluated: testEvaluationCount,
        testPassed: testPassedCount,
      },

      evaluationStages: [
        {
          datasetRole: 'TRAIN',
          label: '학습',
          description: '전략 후보의 초기 성능 평가',
        },
        {
          datasetRole: 'VALIDATION',
          label: '검증',
          description: '전략 후보의 독립 검증',
        },
        {
          datasetRole: 'TEST',
          label: '최종 테스트',
          description: '마지막 20% 데이터의 최종 독립 평가',
        },
      ],

      candidates,

      warnings: [
        '이 API는 기존 평가 결과를 조회하며 새로운 백테스트를 실행하지 않습니다.',
        'TRAIN, VALIDATION, TEST 결과는 서로 구분해서 확인해야 합니다.',
        'TEST 결과가 없는 후보는 아직 최종 독립 평가를 완료하지 않은 상태입니다.',
        'TEST 결과를 확인한 후 전략을 수정하면 해당 TEST 데이터는 더 이상 독립 평가 데이터가 아닙니다.',
        '현재 백테스트 엔진에는 펀딩비, 강제청산, 최소 주문 수량 및 상세 유동성 모델이 반영되지 않았습니다.',
        '백테스트 결과는 미래 수익을 보장하지 않습니다.',
      ],
    });
  } catch (error) {
    console.error('AI strategy comparison error:', error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : '전략 비교 데이터를 불러오는 중 오류가 발생했습니다.',
      },
      500,
    );
  }
}
