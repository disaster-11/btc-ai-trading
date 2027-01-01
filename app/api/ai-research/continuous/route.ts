import { NextRequest, NextResponse } from 'next/server';
import { start, getRun } from 'workflow/api';
import { HookConflictError } from 'workflow/errors';
import { getDatabase } from '../../../../lib/db';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';
import { runContinuousResearchManager } from '../../../../workflows/continuous-research';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function ensureManagerTable() {
  const sql = getDatabase();
  await sql`
    CREATE TABLE IF NOT EXISTS ai_research_continuous_manager (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL DEFAULT 'STOPPED',
      workflow_run_id TEXT,
      current_cycle_id BIGINT,
      timeframe TEXT NOT NULL DEFAULT '1H',
      preferred_model TEXT NOT NULL DEFAULT 'gemini-helium',
      last_analysis JSONB,
      last_error TEXT,
      started_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  return sql;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const rawBody: unknown = await request.json().catch(() => ({}));
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody as Record<string, unknown> : {};
    const timeframe = String(body.timeframe ?? '1H').toUpperCase();
    const preferredModel = String(body.preferredModel ?? 'gemini-helium');
    if (!['1H', '4H', '1D'].includes(timeframe)) return NextResponse.json({ success: false, error: '지원하지 않는 시간봉입니다.' }, { status: 400 });
    if (!['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash'].includes(preferredModel)) return NextResponse.json({ success: false, error: '지원하지 않는 Gemini 모델입니다.' }, { status: 400 });

    const sql = await ensureManagerTable();
    const existing = await sql`SELECT status, workflow_run_id, current_cycle_id FROM ai_research_continuous_manager WHERE id = 1 LIMIT 1`;
    if (existing[0]?.status === 'RUNNING' && existing[0]?.workflow_run_id) {
      try {
        const current = getRun(String(existing[0].workflow_run_id));
        const state = await current.status;
        if (state === 'pending' || state === 'running') return NextResponse.json({ success: true, reused: true, status: 'RUNNING', runId: existing[0].workflow_run_id });
      } catch { /* stale workflow record; create a fresh run below */ }
    }

    await sql`
      INSERT INTO ai_research_continuous_manager (id, status, workflow_run_id, current_cycle_id, timeframe, preferred_model, last_error, started_at, updated_at)
      VALUES (1, 'RUNNING', NULL, NULL, ${timeframe}, ${preferredModel}, NULL, NOW(), NOW())
      ON CONFLICT (id) DO UPDATE SET
        status = 'RUNNING', workflow_run_id = NULL,
        current_cycle_id = COALESCE(ai_research_continuous_manager.current_cycle_id, EXCLUDED.current_cycle_id),
        timeframe = EXCLUDED.timeframe, preferred_model = EXCLUDED.preferred_model,
        last_error = NULL, started_at = NOW(), updated_at = NOW()
    `;

    const run = await start(runContinuousResearchManager, [request.nextUrl.origin], { hook: { token: `btc-ai-continuous-research-manager-${Date.now()}` } });
    await sql`UPDATE ai_research_continuous_manager SET workflow_run_id = ${run.runId}, updated_at = NOW() WHERE id = 1 AND status = 'RUNNING'`;
    return NextResponse.json({ success: true, status: 'RUNNING', runId: run.runId, message: '사이클 간 자율 연구 관리자를 시작했습니다.' });
  } catch (error) {
    if (HookConflictError.is(error) && error.conflictingRunId) return NextResponse.json({ success: true, reused: true, status: 'RUNNING', runId: error.conflictingRunId });
    console.error('[continuous-research] start failed', error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : '자율 연구 시작 실패' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const sql = await ensureManagerTable();
    const rows = await sql`SELECT workflow_run_id, current_cycle_id FROM ai_research_continuous_manager WHERE id = 1 LIMIT 1`;
    const currentCycleId = Number(rows[0]?.current_cycle_id ?? 0);
    if (Number.isSafeInteger(currentCycleId) && currentCycleId > 0) {
      const secret = process.env.MARKET_SIGNING_SECRET;
      if (secret) {
        try {
          await fetch(`${request.nextUrl.origin}/api/ai-research/background/pause`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-research-internal': secret, ...(process.env.VERCEL_AUTOMATION_BYPASS_SECRET ? { 'x-vercel-protection-bypass': process.env.VERCEL_AUTOMATION_BYPASS_SECRET } : {}) },
            body: JSON.stringify({ cycleId: currentCycleId }), cache: 'no-store', signal: AbortSignal.timeout(15_000),
          });
        } catch (error) { console.warn('[continuous-research] could not pause active child cycle', error); }
      }
    }
    if (rows[0]?.workflow_run_id) {
      try {
        const run = getRun(String(rows[0].workflow_run_id));
        const state = await run.status;
        if (state === 'pending' || state === 'running') await run.cancel();
      } catch (error) {
        console.warn('[continuous-research] workflow already stopped', error);
      }
    }
    await sql`UPDATE ai_research_continuous_manager SET status = 'STOPPED', updated_at = NOW() WHERE id = 1`;
    return NextResponse.json({ success: true, status: 'STOPPED', message: '자율 연구 관리자 중지 요청을 기록했습니다.' });
  } catch (error) {
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : '자율 연구 중지 실패' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const sql = await ensureManagerTable();
    const rows = await sql`SELECT status, workflow_run_id, current_cycle_id, timeframe, preferred_model, last_analysis, last_error, started_at, updated_at FROM ai_research_continuous_manager WHERE id = 1 LIMIT 1`;
    return NextResponse.json({ success: true, manager: rows[0] ?? { status: 'STOPPED' } });
  } catch (error) {
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : '자율 연구 상태 조회 실패' }, { status: 500 });
  }
}
