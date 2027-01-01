import { NextRequest, NextResponse } from 'next/server';
import { start, getRun } from 'workflow/api';
import { HookConflictError } from 'workflow/errors';
import { getDatabase } from '../../../../lib/db';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';
import { runAIResearchInBackground } from '../../../../workflows/ai-research';
import { getGeminiResearchPreflight, RESEARCH_GEMINI_MODELS } from '../../../../lib/gemini-preflight';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function getQuotaCooldown(errorMessage: string, errorAt: unknown): { retryAt: Date | null; blockedWithoutRetryAt: boolean; model: string | null } | null {
  const isQuotaError = /HTTP\s*429|free.?tier|quota exceeded|resource_exhausted|requests?.{0,30}per.?day|daily.{0,30}limit|limit.{0,30}day/i.test(errorMessage);
  if (!isQuotaError) return null;

  const modelMatch = errorMessage.match(/(?:model:\s*|HTTP\s*429[, ]+\(?)(gemini-[a-z0-9.-]+)/i);
  const model = modelMatch?.[1] ?? null;
  const retryMatch = errorMessage.match(/Please retry in\s*((?:\d+\s*h)?\s*(?:\d+\s*m)?\s*(?:[\d.]+\s*s)?)/i);
  if (!retryMatch?.[1]) return { retryAt: null, blockedWithoutRetryAt: true, model };

  const parts = retryMatch[1].match(/([\d.]+)\s*([hms])/gi) ?? [];
  const delayMs = parts.reduce((total, part) => {
    const match = part.match(/([\d.]+)\s*([hms])/i);
    if (!match) return total;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    return total + amount * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000);
  }, 0);

  const timestamp = errorAt ? new Date(errorAt as string | number | Date).getTime() : NaN;
  if (!Number.isFinite(timestamp) || delayMs <= 0) return { retryAt: null, blockedWithoutRetryAt: true, model };
  return { retryAt: new Date(timestamp + delayMs + 5_000), blockedWithoutRetryAt: false, model };
}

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
    const preferredModel = body && typeof body === 'object' && !Array.isArray(body)
      ? String((body as Record<string, unknown>).preferredModel ?? 'gemini-3.5-flash-lite')
      : 'gemini-helium';

    if (!Number.isSafeInteger(cycleId) || cycleId <= 0) {
      return NextResponse.json({ success: false, error: '올바른 cycleId가 필요합니다.' }, { status: 400 });
    }

    if (!(RESEARCH_GEMINI_MODELS as readonly string[]).includes(preferredModel)) {
      return NextResponse.json({ success: false, error: '지원하지 않는 Gemini 모델 선택입니다.' }, { status: 400 });
    }

    const sql = await ensureWorkflowRunTable();
    await sql`
      CREATE TABLE IF NOT EXISTS ai_research_model_preferences (
        cycle_id TEXT PRIMARY KEY,
        preferred_model TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `;
    await sql`
      INSERT INTO ai_research_model_preferences (cycle_id, preferred_model, updated_at)
      VALUES (${String(cycleId)}, ${preferredModel}, NOW())
      ON CONFLICT (cycle_id)
      DO UPDATE SET preferred_model = EXCLUDED.preferred_model, updated_at = NOW()
    `;
    const cycles = await sql`
      SELECT id, status
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return NextResponse.json({ success: false, error: '연구 사이클을 찾을 수 없습니다.' }, { status: 404 });
    }

    // Cycle 22 remains active across generation boundaries until the user cancels.
    if (cycleId === 22) {
      await sql`
        UPDATE ai_research_cycles
        SET research_config = jsonb_set(
          COALESCE(research_config, '{}'::jsonb),
          '{continuousResearch}',
          'true'::jsonb,
          true
        )
        WHERE id = 22
      `;
      await sql`
        UPDATE ai_research_runs
        SET research_config = jsonb_set(
          COALESCE(research_config, '{}'::jsonb),
          '{continuousResearch}',
          'true'::jsonb,
          true
        )
        WHERE cycle_id = 22
      `;
    }

    if (!['CREATED', 'RUNNING', 'PAUSED'].includes(String(cycles[0].status))) {
      return NextResponse.json({
        success: false,
        error: `현재 연구 상태(${cycles[0].status})에서는 백그라운드 실행을 시작할 수 없습니다.`,
      }, { status: 409 });
    }

    const persistedRuns = await sql`
      SELECT status, locked_until, last_error, provider_error, updated_at
      FROM ai_research_runs
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const persistedRun = persistedRuns[0] ?? null;
    const isPersistentlyPaused = persistedRun?.status === 'PAUSED';
    const quotaError = isPersistentlyPaused
      ? getQuotaCooldown(String(persistedRun?.provider_error || persistedRun?.last_error || ''), persistedRun?.updated_at)
      : null;

    // A daily quota error belongs to the model named by Google's response.
    // Do not block a different preferred model; the provider adapter will
    // exclude only the exhausted model from this cycle's fallback order.
    const quotaBlocksPreferredModel = quotaError &&
      (!quotaError.model || quotaError.model === preferredModel);

    if (quotaError?.blockedWithoutRetryAt && quotaBlocksPreferredModel) {
      return NextResponse.json({
        success: false,
        status: 'PAUSED',
        error: 'Gemini 무료 한도 초과 기록이 있습니다. 재시도 가능 시각을 확인할 수 없어 안전을 위해 연구를 시작하지 않았습니다. Google AI Studio에서 한도 복구를 확인한 뒤 다시 눌러 주세요.',
      }, { status: 429 });
    }

    if (quotaError?.retryAt && quotaError.retryAt.getTime() > Date.now() && quotaBlocksPreferredModel) {
      const remainingMinutes = Math.ceil((quotaError.retryAt.getTime() - Date.now()) / 60_000);
      return NextResponse.json({
        success: false,
        status: 'PAUSED',
        retryAt: quotaError.retryAt.toISOString(),
        error: 'Gemini 무료 일일 한도 대기 중입니다. 약 ' + remainingMinutes + '분 후 Google AI Studio에서 한도 복구를 확인하고 다시 시작해 주세요. 이번 요청으로 Gemini API를 호출하지 않았습니다.',
      }, { status: 429 });
    }

    const hasActiveCooldown = Boolean(
      persistedRun?.locked_until && new Date(persistedRun.locked_until).getTime() > Date.now()
    );
    const userRequestedPause = String(persistedRun?.last_error ?? '')
      .startsWith('사용자가 백그라운드 연구를 일시 중지했습니다');

    const existing = await sql`
      SELECT workflow_run_id, status
      FROM ai_research_background_runs
      WHERE cycle_id = ${String(cycleId)}
      LIMIT 1
    `;

    // A live durable workflow now owns recoverable PAUSED states and will
    // retry them itself. Reuse it instead of spawning a competing worker.
    // Only an explicit user cancellation should force a fresh workflow.
    if (existing.length > 0 && !userRequestedPause) {
      try {
        const existingRun = getRun(String(existing[0].workflow_run_id));
        const existingStatus = await existingRun.status;
        if (existingStatus === 'pending' || existingStatus === 'running') {
          return NextResponse.json({
            success: true,
            status: persistedRun?.status ?? 'RUNNING',
            runId: String(existing[0].workflow_run_id),
            reused: true,
            message: hasActiveCooldown
              ? '제공자 재시도 대기 중입니다. 예약된 시간이 되면 자동으로 이어서 실행합니다.'
              : '이미 백그라운드 연구가 실행 중입니다.',
          });
        }
      } catch (error) {
        console.warn('Could not inspect previous workflow run; starting a new run.', error);
      }
    }

    const needsFreshWorkflow = userRequestedPause || (isPersistentlyPaused && !hasActiveCooldown);

    // Final server-side safety gate. This reads internal state only and never calls Gemini.
    const preflight = await getGeminiResearchPreflight(cycleId, preferredModel);
    if (!preflight.ready) {
      return NextResponse.json({
        success: false,
        status: 'PAUSED',
        error: preflight.blockers.join(' '),
        preflight,
        message: '재개 전 점검에서 차단 조건이 발견되어 Gemini API를 호출하지 않았습니다.',
      }, { status: 409 });
    }

    // A manual resume starts a fresh durable workflow when the database says
    // the previous run is paused without a scheduled cooldown. Keep the last
    // provider error until a real successful Gemini-backed step clears it.
    await sql`
      UPDATE ai_research_cycles
      SET status = 'RUNNING'
      WHERE id = ${cycleId}
        AND status IN ('CREATED', 'PAUSED', 'RUNNING')
    `;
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

    let runId: string;
    let reused = false;

    try {
      const hookToken = needsFreshWorkflow
        ? `ai-research-cycle-${cycleId}-resume-${Date.now()}`
        : `ai-research-cycle-${cycleId}`;
      const run = await start(
        runAIResearchInBackground,
        [cycleId, request.nextUrl.origin],
        { hook: { token: hookToken } },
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
      status: 'RUNNING',
      runId,
      reused,
      preferredModel,
      message: reused
        ? `기존 백그라운드 연구 실행을 확인했습니다. 우선 모델: ${preferredModel}`
        : `백그라운드 연구를 시작했습니다. 우선 모델: ${preferredModel}. 브라우저를 닫아도 서버에서 계속 진행됩니다.`,
    });
  } catch (error) {
    console.error('Background AI research start failed:', error);
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : '백그라운드 연구를 시작하지 못했습니다.',
    }, { status: 500 });
  }
}
