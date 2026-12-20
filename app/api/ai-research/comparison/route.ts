
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';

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

export async function GET(request: NextRequest) {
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

    // 연구 사이클 확인
    const cycles = await sql`
      SELECT
        id,
        cycle_name,
        instrument,
        timeframe,
        status,
        candidate_count,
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

    // 전략 후보와 TRAIN / VALIDATION 평가 결과 조회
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
          ELSE 3
        END ASC,
        e.created_at ASC
    `;

    // 후보별로 평가 결과 묶기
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

      // 평가 결과가 없는 후보는 기본 정보만 반환
      if (row.dataset_role === null || row.dataset_role === undefined) {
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
          totalReturnPct:
            row.total_return_pct === null
              ? null
              : Number(row.total_return_pct),

          maxDrawdownPct:
            row.max_drawdown_pct === null
              ? null
              : Number(row.max_drawdown_pct),

          winRate:
            row.win_rate === null
              ? null
              : Number(row.win_rate),

          profitFactor:
            row.profit_factor === null
              ? null
              : Number(row.profit_factor),

          totalTrades:
            row.total_trades === null
              ? null
              : Number(row.total_trades),

          totalFees:
            row.total_fees === null
              ? null
              : Number(row.total_fees),

          slippageCost:
            row.slippage_cost === null
              ? null
              : Number(row.slippage_cost),
        },

        passed: row.evaluation_passed,
        rejectionReason: row.evaluation_rejection_reason,
        rawMetrics: row.metrics,
        evaluationConfig: row.evaluation_config,
        evaluatedAt: row.evaluated_at,
      });
    }

    const candidates = Array.from(candidateMap.values());

    const passedCount = candidates.filter(
      (candidate) => candidate.status === 'PASSED',
    ).length;

    const rejectedCount = candidates.filter(
      (candidate) => candidate.status === 'REJECTED',
    ).length;

    const pendingCount = candidates.filter(
      (candidate) =>
        candidate.status !== 'PASSED' &&
        candidate.status !== 'REJECTED',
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
      },

      candidates,

      warnings: [
        '이 API는 기존 평가 결과를 조회하며 새로운 백테스트를 실행하지 않습니다.',
        'TRAIN과 VALIDATION 결과를 구분해서 확인해야 합니다.',
        '현재 데이터에는 최종 TEST 평가 결과가 포함되어 있지 않을 수 있습니다.',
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
