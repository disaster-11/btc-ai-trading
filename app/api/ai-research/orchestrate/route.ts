
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_GENERATIONS = 5;
const LOCK_MINUTES = 10;

function response(
  data: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(data, { status });
}

function parseCycleId(value: unknown): string | null {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
  ) {
    return String(value);
  }

  if (
    typeof value === 'string' &&
    /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value))
  ) {
    return value;
  }

  return null;
}

async function callInternalApi(
  origin: string,
  path: string,
  body: Record<string, unknown>,
) {
  const result = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-research-internal':
        process.env.MARKET_SIGNING_SECRET ?? '',
      'x-vercel-protection-bypass':
        process.env.VERCEL_AUTOMATION_BYPASS_SECRET ?? '',
    },
    body: JSON.stringify(body),
    cache: 'no-store',
  });

  let data: Record<string, unknown>;

  try {
    data = await result.json();
  } catch {
    throw new Error(
      `${path} 응답을 JSON으로 해석할 수 없습니다.`,
    );
  }

  if (!result.ok || data.success !== true) {
    throw new Error(
      typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : `${path} 요청에 실패했습니다. HTTP ${result.status}`,
    );
  }

  return data;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) {
    return unauthorizedResearchResponse();
  }

  let cycleId: string | null = null;
  let lockAcquired = false;

  const sql = getDatabase();

  try {
    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return response(
        {
          success: false,
          error: '요청 JSON이 올바르지 않습니다.',
        },
        400,
      );
    }

    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    ) {
      return response(
        {
          success: false,
          error: '요청 데이터가 올바르지 않습니다.',
        },
        400,
      );
    }

    cycleId = parseCycleId(
      (body as Record<string, unknown>).cycleId,
    );

    if (!cycleId) {
      return response(
        {
          success: false,
          error: '올바른 cycleId가 필요합니다.',
        },
        400,
      );
    }

    const cycles = await sql`
      SELECT id, status, instrument, timeframe, research_config
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return response(
        {
          success: false,
          error: '연구 사이클을 찾을 수 없습니다.',
        },
        404,
      );
    }

    const cycle = cycles[0];

    if (
      cycle.instrument !== 'BTC-USDT' ||
      !['1H', '4H', '1D'].includes(String(cycle.timeframe))
    ) {
      return response(
        {
          success: false,
          error: '지원하지 않는 연구 대상입니다.',
        },
        400,
      );
    }

    if (
      !['CREATED', 'RUNNING'].includes(String(cycle.status))
    ) {
      return response(
        {
          success: false,
          error: `현재 연구 사이클 상태에서는 실행할 수 없습니다: ${cycle.status}`,
        },
        409,
      );
    }

    await sql`
      INSERT INTO ai_research_runs (
        cycle_id,
        status,
        current_generation,
        max_generations,
        current_step,
        research_config,
        created_at,
        updated_at
      )
      VALUES (
        ${cycleId},
        'CREATED',
        1,
        ${MAX_GENERATIONS},
        'GENERATE',
        ${JSON.stringify(
          cycle.research_config &&
          typeof cycle.research_config === 'object'
            ? cycle.research_config
            : {},
        )}::jsonb,
        NOW(),
        NOW()
      )
      ON CONFLICT (cycle_id) DO NOTHING
    `;

    const claimed = await sql`
      UPDATE ai_research_runs
      SET
        status = 'RUNNING',
        locked_until = NOW() + (${LOCK_MINUTES} * INTERVAL '1 minute'),
        last_heartbeat_at = NOW(),
        started_at = COALESCE(started_at, NOW()),
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
        AND status IN ('CREATED', 'RUNNING', 'PAUSED')
        AND (
          locked_until IS NULL
          OR locked_until < NOW()
        )
      RETURNING
        id,
        status,
        current_generation,
        max_generations,
        current_step,
        attempt_count
    `;

    if (claimed.length === 0) {
      const current = await sql`
        SELECT
          status,
          current_generation,
          max_generations,
          current_step,
          locked_until
        FROM ai_research_runs
        WHERE cycle_id = ${cycleId}
        LIMIT 1
      `;

      if (current.length === 0) {
        throw new Error(
          '자동 연구 실행 정보를 찾을 수 없습니다.',
        );
      }

      return response(
        {
          success: false,
          message: '이미 실행 중이거나 완료된 연구 작업입니다.',
          run: current[0],
        },
        409,
      );
    }

    lockAcquired = true;

    const run = claimed[0];

    const generation = Number(run.current_generation);
    const maxGenerations = Number(run.max_generations);

    if (
      !Number.isInteger(generation) ||
      !Number.isInteger(maxGenerations) ||
      generation < 1 ||
      generation > maxGenerations ||
      maxGenerations < 1 ||
      maxGenerations > MAX_GENERATIONS
    ) {
      throw new Error(
        '자동 연구 세대 설정이 올바르지 않습니다.',
      );
    }

    const candidates = await sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
          WHERE status = 'GENERATED'
        )::int AS pending
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND generation = ${generation}
    `;

    const generationTotal = Number(
      candidates[0]?.total ?? 0,
    );
    const pendingCount = Number(
      candidates[0]?.pending ?? 0,
    );

    const origin = request.nextUrl.origin;

    if (generationTotal === 0) {
      const generated = await callInternalApi(
        origin,
        '/api/ai-research/generate',
        {
          cycleId,
          generation,
        },
      );

      await sql`
        UPDATE ai_research_runs
        SET
          current_step = 'EVALUATE',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          last_heartbeat_at = NOW(),
          locked_until = NULL,
          updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;

      lockAcquired = false;

      return response({
        success: true,
        message: `${generation}세대 전략 생성이 완료되었습니다. 다음 단계는 평가입니다.`,
        cycleId,
        generation,
        action: 'GENERATE',
        nextStep: 'EVALUATE',
        result: generated,
      });
    }

    if (pendingCount > 0) {
      const evaluated = await callInternalApi(
        origin,
        '/api/ai-research/evaluate',
        { cycleId },
      );

      const remaining = await sql`
        SELECT COUNT(*)::int AS count
        FROM ai_strategy_candidates
        WHERE cycle_id = ${cycleId}
          AND generation = ${generation}
          AND status = 'GENERATED'
      `;

      const remainingCount = Number(
        remaining[0]?.count ?? 0,
      );

      if (remainingCount > 0) {
        await sql`
          UPDATE ai_research_runs
          SET
            current_step = 'EVALUATE',
            attempt_count = attempt_count + 1,
            last_error = NULL,
            last_heartbeat_at = NOW(),
            locked_until = NULL,
            updated_at = NOW()
          WHERE cycle_id = ${cycleId}
        `;

        lockAcquired = false;

        return response({
          success: true,
          message: `${generation}세대 일부 평가가 완료되었습니다. 남은 후보를 이어서 평가해야 합니다.`,
          cycleId,
          generation,
          action: 'EVALUATE',
          remainingCandidates: remainingCount,
          nextStep: 'EVALUATE',
          result: evaluated,
        });
      }
    }

    const finalCounts = await sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
          WHERE status = 'GENERATED'
        )::int AS pending
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND generation = ${generation}
    `;

    const finalTotal = Number(
      finalCounts[0]?.total ?? 0,
    );
    const finalPending = Number(
      finalCounts[0]?.pending ?? 0,
    );

    if (finalTotal === 0 || finalPending > 0) {
      throw new Error(
        '현재 세대의 전략 평가가 완료되지 않았습니다.',
      );
    }

    // Each completed generation must receive one AI cohort diagnosis.
    // The diagnosis endpoint reads TRAIN/VALIDATION only; it never reads TEST candles.
    const runStateRows = await sql`
      SELECT research_config, last_error, updated_at
      FROM ai_research_runs
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const runState = runStateRows[0] ?? {};
    const runConfig = runState.research_config &&
      typeof runState.research_config === 'object'
      ? runState.research_config as Record<string, unknown>
      : {};
    const autonomous = runConfig.autonomousResearch &&
      typeof runConfig.autonomousResearch === 'object'
      ? runConfig.autonomousResearch as Record<string, unknown>
      : {};
    const analyses = autonomous.analyses &&
      typeof autonomous.analyses === 'object' &&
      !Array.isArray(autonomous.analyses)
      ? autonomous.analyses as Record<string, unknown>
      : {};

    // Recover legacy runs at the orchestration boundary, before the analyze
    // endpoint can be skipped or blocked by its exhausted internal quota.
    const legacyError = runState.last_error;
    const attemptsExhausted = Number(autonomous.geminiAttempts ?? 0) >= 10;
    const hasNoPriorAnalysis = Object.keys(analyses).length === 0;
    const legacyMaskedQuotaError = typeof legacyError === 'string' &&
      /Gemini 요청 한도\s*\(\s*10회\s*\)/i.test(legacyError) &&
      attemptsExhausted && hasNoPriorAnalysis;
    // A prior 503 may have been hidden by the generic internal-cap message.
    // Recover any exhausted, analysis-free run with that cap message; choose
    // the cooldown based on explicit provider evidence when it is available.
    const legacyExhaustedRun = typeof legacyError === 'string' &&
      /Gemini 요청 한도\s*\(\s*10회\s*\)/i.test(legacyError) &&
      attemptsExhausted && hasNoPriorAnalysis;
    if ((legacyMaskedQuotaError || legacyExhaustedRun) &&
        autonomous.quotaRecoveryApplied !== true &&
        typeof autonomous.providerRetryAfterAt !== 'string') {
      const errorTime = new Date(runState.updated_at).getTime();
      const recoveryBaseTime = Number.isFinite(errorTime) ? errorTime : Date.now();
      const wasDailyQuota = /HTTP\s*429|quota exceeded|requests per day limit exceeded|free_tier_requests/i.test(legacyError);
      const wasProviderOverload = /HTTP\s*503/i.test(legacyError);
      const recoveryDelayMs = wasDailyQuota ? 4 * 60 * 60 * 1000 : 5 * 60 * 1000;
      const retryAt = new Date(recoveryBaseTime + recoveryDelayMs);
      await sql`
        UPDATE ai_research_runs
        SET research_config = jsonb_set(
          COALESCE(research_config, '{}'::jsonb),
          '{autonomousResearch}',
          COALESCE(research_config->'autonomousResearch', '{}'::jsonb)
          || jsonb_build_object(
            'geminiAttempts',
            GREATEST(COALESCE((research_config #>> '{autonomousResearch,geminiAttempts}')::int, 1) - 1, 0),
            'providerRetryAfterAt',
            ${retryAt.toISOString()}::text,
            'quotaRecoveryApplied',
            TRUE
          ),
          TRUE
        ),
        updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;
      if (retryAt.getTime() > Date.now()) {
        throw new Error(
          `기존 Gemini 무료 등급 한도 초과 기록을 복구했습니다. ${retryAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} 이후 재개해 주세요. 추가 요청은 보내지 않았습니다.`,
        );
      }
    }

    const savedRetryAfterAt = typeof autonomous.providerRetryAfterAt === 'string'
      ? Date.parse(autonomous.providerRetryAfterAt)
      : NaN;
    if (Number.isFinite(savedRetryAfterAt) && savedRetryAfterAt > Date.now()) {
      throw new Error(
        `Gemini 제공자 한도 대기 중입니다. ${new Date(savedRetryAfterAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} 이후 기존 연구를 재개해 주세요. 추가 요청은 보내지 않았습니다.`,
      );
    }

    let generationAnalysis = analyses[String(generation)] as Record<string, unknown> | undefined;

    if (!generationAnalysis) {
      await sql`
        UPDATE ai_research_runs
        SET current_step = 'ANALYZE',
            last_heartbeat_at = NOW(),
            updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;

      const analyzed = await callInternalApi(
        origin,
        '/api/ai-research/analyze',
        { cycleId },
      );
      generationAnalysis = analyzed.analysis as Record<string, unknown>;
    }

    const nextGenerationPlan =
      generationAnalysis?.nextGeneration &&
      typeof generationAnalysis.nextGeneration === 'object'
        ? generationAnalysis.nextGeneration as Record<string, unknown>
        : {};
    const aiDecision = nextGenerationPlan.decision === 'STOP' ? 'STOP' : 'CONTINUE';
    const aiDecisionReason =
      typeof nextGenerationPlan.decisionReason === 'string'
        ? nextGenerationPlan.decisionReason
        : '';

    if (generation < maxGenerations && aiDecision === 'CONTINUE') {
      const nextGeneration = generation + 1;

      await sql`
        UPDATE ai_research_runs
        SET
          current_generation = ${nextGeneration},
          current_step = 'GENERATE',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          last_heartbeat_at = NOW(),
          locked_until = NULL,
          updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;

      lockAcquired = false;

      return response({
        success: true,
        message: `${generation}세대 평가와 AI 비교 분석이 완료되었습니다. ${nextGeneration}세대 연구를 시작합니다.`,
        cycleId,
        completedGeneration: generation,
        currentGeneration: nextGeneration,
        nextStep: 'GENERATE',
        aiDecision,
        status: 'RUNNING',
      });
    }

    await sql`
      UPDATE ai_research_runs
      SET
        status = 'COMPLETED',
        current_step = 'COMPLETED',
        completed_at = NOW(),
        last_error = NULL,
        last_heartbeat_at = NOW(),
        locked_until = NULL,
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
    `;

    await sql`
      UPDATE ai_research_cycles
      SET
        status = 'COMPLETED',
        completed_at = NOW(),
        total_candidates = (
          SELECT COUNT(*)::int
          FROM ai_strategy_candidates
          WHERE cycle_id = ${cycleId}
        ),
        completed_candidates = (
          SELECT COUNT(*)::int
          FROM ai_strategy_candidates
          WHERE cycle_id = ${cycleId}
            AND status IN ('PASSED', 'REJECTED')
        )
      WHERE id = ${cycleId}
    `;

    lockAcquired = false;

    const stopReason = aiDecision === 'STOP'
      ? (aiDecisionReason || 'AI 분석에서 추가 연구 중단을 권고했습니다.')
      : `최대 ${maxGenerations}세대에 도달했습니다.`;

    return response({
      success: true,
      message: `자율 AI 전략 연구가 완료되었습니다. ${generation}세대까지 분석했습니다. 독립 TEST는 실행하지 않았습니다.`,
      cycleId,
      completedGeneration: generation,
      status: 'COMPLETED',
      aiDecision,
      stopReason,
      nextStep: 'FINAL_TEST_REVIEW',
    });
  } catch (error) {
    console.error(
      'AI research orchestration error:',
      error,
    );

    if (cycleId && lockAcquired) {
      try {
        await sql`
          UPDATE ai_research_runs
          SET
            status = 'PAUSED',
            last_error = ${
              error instanceof Error
                ? error.message.slice(0, 2000)
                : 'Unknown error'
            },
            attempt_count = attempt_count + 1,
            last_heartbeat_at = NOW(),
            locked_until = NULL,
            updated_at = NOW()
          WHERE cycle_id = ${cycleId}
            AND status = 'RUNNING'
        `;
      } catch (releaseError) {
        console.error(
          'AI research lock release failed:',
          releaseError,
        );
      }
    }

    return response(
      {
        success: false,
        message: '자동 연구 단계에서 오류가 발생했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
        resumable: true,
      },
      500,
    );
  }
}
