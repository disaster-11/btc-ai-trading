
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '@/lib/db';
import { getGeminiModelCooldowns, getGeminiRequestLimit } from '../../../../lib/gemini-usage';

import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const dynamic = 'force-dynamic';

let providerErrorColumnReady = false;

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
    if (!providerErrorColumnReady) {
      await sql`
        ALTER TABLE ai_research_runs
        ADD COLUMN IF NOT EXISTS provider_error TEXT
      `;
      providerErrorColumnReady = true;
    }
    const [cycleRows, runRows, candidateRows, backgroundRows, evaluationRows] =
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
            provider_error,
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
          SELECT status, workflow_run_id, updated_at
          FROM ai_research_background_runs
          WHERE cycle_id = ${String(cycleId)}
          LIMIT 1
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

    let reviewRows: unknown[] = [];
    try {
      reviewRows = await sql`
        SELECT generation, review, created_at
        FROM ai_research_generation_reviews
        WHERE cycle_id = ${String(cycleId)}
        ORDER BY generation ASC
      `;
    } catch {
      // Older cycles may not have reached their first AI review yet.
    }

    let preferredGeminiModel = 'gemini-3.5-flash-lite';
    try {
      const preferenceRows = await sql`
        SELECT preferred_model
        FROM ai_research_model_preferences
        WHERE cycle_id = ${String(cycleId)}
        LIMIT 1
      `;
      const savedPreference = String(preferenceRows[0]?.preferred_model ?? '');
      if (['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'].includes(savedPreference)) {
        preferredGeminiModel = savedPreference;
      }
    } catch {
      // Keep the status default aligned with the research-start UI.
    }

    let geminiRequestCount = 0;
    let geminiModelUsage: { model: string; requestCount: number }[] = [];
    let geminiRequestLogs: { id: number; model: string; status: string; startedAt: string; completedAt: string | null; durationMs: number | null; httpStatus: number | null; errorMessage: string | null }[] = [];
    try {
      const usageRows = await sql`
        SELECT request_count FROM ai_research_gemini_usage
        WHERE cycle_id = ${String(cycleId)} LIMIT 1
      `;
      geminiRequestCount = Number(usageRows[0]?.request_count ?? 0);
      const modelRows = await sql`
        SELECT model, request_count
        FROM ai_research_gemini_model_usage
        WHERE cycle_id = ${String(cycleId)}
        ORDER BY request_count DESC, model ASC
      `;
      geminiModelUsage = modelRows.map((row) => ({
        model: String(row.model),
        requestCount: Number(row.request_count ?? 0),
      }));
      const logRows = await sql`
        SELECT id, model, status, started_at, completed_at, duration_ms, http_status, error_message
        FROM ai_research_gemini_request_logs
        WHERE cycle_id = ${String(cycleId)}
        ORDER BY id DESC
        LIMIT 30
      `;
      geminiRequestLogs = logRows.map((row) => ({
        id: Number(row.id),
        model: String(row.model),
        status: String(row.status),
        startedAt: new Date(row.started_at).toISOString(),
        completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
        httpStatus: row.http_status == null ? null : Number(row.http_status),
        errorMessage: row.error_message == null ? null : String(row.error_message),
      }));
    } catch {
      // The usage table is created on the first Gemini request.
    }

    if (cycleRows.length === 0) {
      return NextResponse.json(
        { error: `연구번호 #${cycleId}는 아직 연구되지 않았습니다. 존재하는 연구번호를 선택해 주세요.`, code: 'RESEARCH_NOT_FOUND', cycleId },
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
    const backgroundRun = backgroundRows[0] ?? null;
    const backgroundStatus = String(backgroundRun?.status ?? '');
    const effectiveRunStatus = run?.status === 'COMPLETED' && ['RUNNING', 'FAILED', 'PAUSED'].includes(backgroundStatus)
      ? backgroundStatus
      : run?.status;
    const requestLimit = await getGeminiRequestLimit(String(cycleId));
    const cooldowns = await getGeminiModelCooldowns(String(cycleId));
    const storedRunError = typeof run?.last_error === 'string' ? run.last_error : '';
    const isObsoleteBudgetError = /Gemini 안전 호출 상한\(10회\)|Gemini 호출 상한\(10회\)/i.test(storedRunError)
      && geminiRequestCount < requestLimit;
    const visibleRunError = isObsoleteBudgetError ? null : (storedRunError || null);
    const lastError = typeof run?.provider_error === 'string' && run.provider_error
      ? run.provider_error
      : isObsoleteBudgetError ? '' : storedRunError;
    const dailyLimit = /free.?tier|per.?day|daily|generate_content_free_tier_requests|requests?\s*per\s*day|day.{0,40}limit|limit.{0,40}day/i.test(lastError);
    const rateLimit = /HTTP\s+429|rate.?limit|RESOURCE_EXHAUSTED/i.test(lastError);
    const overloaded = /HTTP\s+503|high demand|overloaded|over capacity/i.test(lastError);
    const providerStatus = cooldowns.some((item) => item.dailyQuota)
      ? { code: 'MODEL_COOLDOWN', label: '일부 Gemini 모델의 무료 일일 한도 소진', detail: cooldowns.filter((item) => item.dailyQuota).map((item) => item.model).join(', ') + ' 모델은 한도 복구 확인 전까지 제외합니다. 다른 사용 가능한 모델은 계속 사용할 수 있습니다.', retryAt: null }
      : cooldowns.length
        ? { code: 'MODEL_COOLDOWN', label: '일부 Gemini 모델 일시 대기', detail: cooldowns.map((item) => item.model + ': ' + item.reason).join(' · ') + '. 대기 중인 모델을 제외하고 다른 모델을 시도합니다.', retryAt: cooldowns.find((item) => item.cooldownUntil)?.cooldownUntil ?? null }
      : dailyLimit
      ? { code: 'DAILY_LIMIT', label: 'Gemini 무료 일일 한도 소진', detail: '자동 재시도는 중지했습니다. AI Studio에서 한도 복구를 확인한 뒤 직접 연구를 재개하세요.', retryAt: null }
      : rateLimit
        ? { code: 'RATE_LIMIT', label: 'Gemini 요청 한도 도달', detail: '짧은 시간 요청 한도에 걸려 재시도 대기 중입니다.', retryAt: run?.locked_until ?? null }
        : overloaded
          ? { code: 'OVERLOADED', label: 'Gemini 서버 혼잡', detail: '제공자 과부하로 재시도 대기 중입니다.', retryAt: run?.locked_until ?? null }
          : run?.status === 'PAUSED' && run?.locked_until
            ? { code: 'WAITING', label: '재시도 대기', detail: '예약된 시각에 자동으로 이어서 실행합니다.', retryAt: run.locked_until }
            : { code: 'READY', label: '제공자 제한 감지 안 됨', detail: '현재 저장된 제공자 제한 오류가 없습니다.', retryAt: null };

    return NextResponse.json({
      success: true,
      cycle: {
        ...cycleRows[0],
        // The run row is authoritative if an older cycle row was left stale.
        status: ['RUNNING', 'CREATED', 'PAUSED', 'COMPLETED', 'FAILED'].includes(String(effectiveRunStatus))
          ? String(effectiveRunStatus)
          : String(cycleRows[0].status),
      },
      run: run ? { ...run, status: effectiveRunStatus } : run,
      backgroundRun,
      providerStatus,
      progress: {
        currentGeneration: run?.current_generation ?? 0,
        maxGenerations: run?.max_generations ?? 5,
        currentStep: run?.status === 'COMPLETED' && ['RUNNING', 'FAILED', 'PAUSED'].includes(backgroundStatus)
          ? 'FINAL_VALIDATION'
          : run?.current_step ?? 'NOT_STARTED',
        runStatus: effectiveRunStatus ?? 'NOT_STARTED',
      },
      candidates: {
        total: Object.values(candidateCounts).reduce(
          (sum, count) => sum + count,
          0
        ),
        byStatus: candidateCounts,
      },
      evaluations: evaluationRows,
      reviews: reviewRows,
      preferredGeminiModel,
      geminiUsage: { requestCount: geminiRequestCount, plannedCalls: requestLimit, models: geminiModelUsage, logs: geminiRequestLogs, cooldowns },
      error: visibleRunError,
    });
  } catch (error) {
    console.error('AI research status error:', error);

    return NextResponse.json(
      { error: '연구 진행 상황을 불러오지 못했습니다.' },
      { status: 500 }
    );
  }
}
