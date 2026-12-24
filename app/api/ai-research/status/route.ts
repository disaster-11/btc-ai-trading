
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '@/lib/db';

import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const dynamic = 'force-dynamic';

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

    // 기존 5세대 연구의 상태를 조회할 때도 현재 2세대 파일럿 상한을
    // 적용한다. 현재 세대가 1~2인 실행만 상한을 낮추며,
    // 전략/평가 기록과 현재 세대 값은 변경하지 않는다.
    await sql`
      UPDATE ai_research_runs
      SET
        max_generations = 2,
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
        AND current_generation BETWEEN 1 AND 2
        AND max_generations > 2
    `;

    const [cycleRows, runRows, candidateRows, evaluationRows] =
      await Promise.all([
        sql`
          SELECT
            id,
            status,
            total_candidates
          FROM ai_research_cycles
          WHERE id = ${cycleId}
          LIMIT 1
        `,

        sql`
          SELECT
            id,
            status,
            current_generation,
            max_generations,
            current_step,
            last_error,
            attempt_count,
            last_heartbeat_at,
            started_at,
            completed_at,
            locked_until
          FROM ai_research_runs
          WHERE cycle_id = ${cycleId}
          LIMIT 1
        `,

        sql`
          SELECT
            status,
            COUNT(*)::int AS count
          FROM ai_strategy_candidates
          WHERE cycle_id = ${cycleId}
          GROUP BY status
        `,

        sql`
          SELECT
            evaluation_stage,
            dataset_role,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE passed = TRUE)::int AS passed,
            COUNT(*) FILTER (WHERE passed = FALSE)::int AS failed
          FROM ai_strategy_evaluations
          WHERE candidate_id IN (
            SELECT id
            FROM ai_strategy_candidates
            WHERE cycle_id = ${cycleId}
          )
          GROUP BY evaluation_stage, dataset_role
          ORDER BY evaluation_stage, dataset_role
        `,
      ]);

    if (cycleRows.length === 0) {
      return NextResponse.json(
        { error: '해당 연구 사이클을 찾을 수 없습니다.' },
        { status: 404 }
      );
    }

    const candidateCounts: Record<string, number> = {};

    for (const row of candidateRows as {
      status: string;
      count: number;
    }[]) {
      candidateCounts[row.status] = Number(row.count);
    }

    const run = runRows[0] ?? null;

    return NextResponse.json({
      success: true,
      cycle: cycleRows[0],
      run,
      progress: {
        currentGeneration: run?.current_generation ?? 0,
        maxGenerations: run?.max_generations ?? 2,
        currentStep: run?.current_step ?? 'NOT_STARTED',
        runStatus: run?.status ?? 'NOT_STARTED',
      },
      candidates: {
        total: Object.values(candidateCounts).reduce(
          (sum, count) => sum + count,
          0
        ),
        byStatus: candidateCounts,
      },
      evaluations: evaluationRows,
      error: run?.last_error ?? null,
    });
  } catch (error) {
    console.error('AI research status error:', error);

    return NextResponse.json(
      { error: '연구 진행 상황을 불러오지 못했습니다.' },
      { status: 500 }
    );
  }
}
