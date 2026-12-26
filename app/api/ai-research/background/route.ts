import { NextRequest, NextResponse } from 'next/server';
import { start, getRun } from 'workflow/api';
import { HookConflictError } from 'workflow/errors';
import { getDatabase } from '../../../../lib/db';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';
import { runAIResearchInBackground } from '../../../../workflows/ai-research';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function ensureWorkflowRunTable() {
  const sql = getDatabase();
  await sql`
    CREATE TABLE IF NOT EXISTS ai_research_background_runs (
      cycle_id TEXT PRIMARY KEY,
      workflow_run_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'RUNNING',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  return sql;
}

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

    const sql = await ensureWorkflowRunTable();
    const cycles = await sql`
      SELECT id, status
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return NextResponse.json({ success: false, error: '연구 사이클을 찾을 수 없습니다.' }, { status: 404 });
    }

    if (!['CREATED', 'RUNNING'].includes(String(cycles[0].status))) {
      return NextResponse.json({
        success: false,
        error: `현재 연구 상태(${cycles[0].status})에서는 백그라운드 실행을 시작할 수 없습니다.`,
      }, { status: 409 });
    }

    const existing = await sql`
      SELECT workflow_run_id, status
      FROM ai_research_background_runs
      WHERE cycle_id = ${String(cycleId)}
      LIMIT 1
    `;

    // A user-initiated resume clears a manual/non-retryable pause while
    // preserving any provider cooldown that has not expired yet.
    await sql`
      UPDATE ai_research_runs
      SET
        status = 'RUNNING',
        last_error = NULL,
        locked_until = CASE
          WHEN locked_until > NOW() THEN locked_until
          ELSE NULL
        END,
        last_heartbeat_at = NOW(),
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
        AND status = 'PAUSED'
    `;

    if (existing.length > 0) {
      try {
        const existingRun = getRun(String(existing[0].workflow_run_id));
        const existingStatus = await existingRun.status;
        if (existingStatus === 'pending' || existingStatus === 'running') {
          return NextResponse.json({
            success: true,
            runId: String(existing[0].workflow_run_id),
            reused: true,
            message: '이미 백그라운드 연구가 실행 중입니다.',
          });
        }
      } catch (error) {
        console.warn('Could not inspect previous workflow run; starting a new run.', error);
      }
    }

    let runId: string;
    let reused = false;

    try {
      const run = await start(
        runAIResearchInBackground,
        [cycleId, request.nextUrl.origin],
        { hook: { token: `ai-research-cycle-${cycleId}` } },
      );
      runId = run.runId;
    } catch (error) {
      if (!HookConflictError.is(error) || !error.conflictingRunId) throw error;
      runId = error.conflictingRunId;
      reused = true;
    }

    await sql`
      INSERT INTO ai_research_background_runs (cycle_id, workflow_run_id, status, updated_at)
      VALUES (${String(cycleId)}, ${runId}, 'RUNNING', NOW())
      ON CONFLICT (cycle_id)
      DO UPDATE SET
        workflow_run_id = EXCLUDED.workflow_run_id,
        status = 'RUNNING',
        updated_at = NOW()
    `;

    return NextResponse.json({
      success: true,
      runId,
      reused,
      message: reused
        ? '기존 백그라운드 연구 실행을 확인했습니다.'
        : '백그라운드 연구를 시작했습니다. 브라우저를 닫아도 서버에서 계속 진행됩니다.',
    });
  } catch (error) {
    console.error('Background AI research start failed:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : '백그라운드 연구를 시작하지 못했습니다.',
    }, { status: 500 });
  }
}
