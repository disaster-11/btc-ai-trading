import { NextRequest, NextResponse } from 'next/server';
import { getRun } from 'workflow/api';
import { getDatabase } from '../../../../../lib/db';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const body: unknown = await request.json();
    const cycleId = body && typeof body === 'object' && !Array.isArray(body)
      ? Number((body as Record<string, unknown>).cycleId)
      : NaN;

    if (!Number.isSafeInteger(cycleId) || cycleId <= 0) {
      return NextResponse.json({ success: false, error: '올바른 cycleId가 필요합니다.' }, { status: 400 });
    }

    const sql = getDatabase();
    await sql`
      ALTER TABLE ai_research_runs
      ADD COLUMN IF NOT EXISTS provider_error TEXT
    `;
    await sql`
      CREATE TABLE IF NOT EXISTS ai_research_background_runs (
        cycle_id TEXT PRIMARY KEY,
        workflow_run_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'RUNNING',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;

    const rows = await sql`
      SELECT workflow_run_id
      FROM ai_research_background_runs
      WHERE cycle_id = ${String(cycleId)}
      LIMIT 1
    `;

    if (rows.length > 0) {
      try {
        const run = getRun(String(rows[0].workflow_run_id));
        const status = await run.status;
        if (status === 'pending' || status === 'running') {
          await run.cancel();
        }
      } catch (error) {
        console.warn('Background workflow was already stopped or unavailable.', error);
      }
    }

    const updated = await sql`
      UPDATE ai_research_runs
      SET
        status = 'PAUSED',
        locked_until = NULL,
        provider_error = CASE
          WHEN last_error IS NOT NULL
            AND last_error NOT LIKE '사용자가 백그라운드 연구를 일시 중지했습니다%'
          THEN last_error
          ELSE provider_error
        END,
        last_error = '사용자가 백그라운드 연구를 일시 중지했습니다.',
        last_heartbeat_at = NOW(),
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
        AND status IN ('CREATED', 'RUNNING', 'PAUSED')
      RETURNING status, current_generation, current_step
    `;

    await sql`
      UPDATE ai_research_background_runs
      SET status = 'CANCELLED', updated_at = NOW()
      WHERE cycle_id = ${String(cycleId)}
    `;
    await sql`
      UPDATE ai_research_cycles
      SET status = 'PAUSED'
      WHERE id = ${cycleId}
        AND status <> 'COMPLETED'
    `;

    if (updated.length === 0) {
      return NextResponse.json({
        success: true,
        message: '실행 중인 연구 작업이 없어 상태를 변경하지 않았습니다.',
      });
    }

    return NextResponse.json({
      success: true,
      message: '백그라운드 연구를 일시 중지했습니다. 진행 상태는 저장되어 있습니다.',
      run: updated[0],
    });
  } catch (error) {
    console.error('Background AI research pause failed:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : '백그라운드 연구를 중지하지 못했습니다.',
    }, { status: 500 });
  }
}
