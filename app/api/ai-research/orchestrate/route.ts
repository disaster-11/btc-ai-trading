
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const MAX_GENERATIONS = 6;
const DEFAULT_CANDIDATES_PER_GENERATION = 8;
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

function isGeminiDailyQuotaError(message: string): boolean {
  return /free.?tier|per.?day|daily|generate_content_free_tier_requests|requests?\s*per\s*day|day.{0,40}limit|limit.{0,40}day/i.test(message);
}

function getProviderRetryDelayMs(errorMessage: string): number | null {
  // Unattended retries are limited to the manually selected Flash Lite model.
  if (!/gemini-3\.5-flash-lite/i.test(errorMessage)) return null;

  // Daily free quota exhaustion must wait for Google's reset, not be polled.
  if (/generate_content_free_tier_requests|requests?.{0,30}per.?day|daily.{0,30}(quota|limit)|quota.{0,30}resets?|limit.{0,30}per.?day/i.test(errorMessage)) {
    return null;
  }

  // Honor an explicit provider retry interval for HTTP 429; otherwise back off.
  if (/HTTP\s*429/i.test(errorMessage)) {
    const retry = errorMessage.match(/Please retry in\s*((?:\d+\s*h)?\s*(?:\d+\s*m)?\s*(?:[\d.]+\s*s)?)/i);
    const parts = retry?.[1]?.match(/([\d.]+)\s*([hms])/gi) ?? [];
    const parsed = parts.reduce((total, part) => {
      const match = part.match(/([\d.]+)\s*([hms])/i);
      if (!match) return total;
      const unit = match[2].toLowerCase();
      return total + Number(match[1]) * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000);
    }, 0);
    return 60_000;
  }

  if (/MAX_TOKENS|완전한 JSON 객체|올바른 JSON 형식|candidates 배열|후보 \d+개를 반환/i.test(errorMessage)) return 60_000;
  if (/timed?\s*out|AbortError/i.test(errorMessage)) return 60_000;
  if (/HTTP\s*503/i.test(errorMessage)) return 60_000;
  if (/HTTP\s*500|HTTP\s*502|HTTP\s*504|ECONNRESET|fetch failed|overloaded|high demand/i.test(errorMessage)) {
    return 60_000;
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
    const baseError =
      typeof data.error === 'string'
        ? data.error
        : typeof data.message === 'string'
          ? data.message
          : `${path} 요청에 실패했습니다. HTTP ${result.status}`;

    // Preserve candidate-level validation diagnostics for persisted run errors.
    const rejectedCandidates = Array.isArray(data.rejectedCandidates)
      ? data.rejectedCandidates
      : [];
    const diagnostic = rejectedCandidates.length > 0
      ? ' 후보 탈락 상세: ' + JSON.stringify(rejectedCandidates).slice(0, 1400)
      : '';

    throw new Error((baseError + diagnostic).slice(0, 2000));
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
    await sql`
      ALTER TABLE ai_research_runs
      ADD COLUMN IF NOT EXISTS provider_error TEXT
    `;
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
    const cycleConfig =
      cycle.research_config && typeof cycle.research_config === 'object' && !Array.isArray(cycle.research_config)
        ? cycle.research_config as Record<string, unknown>
        : {};
    const configuredCandidateCount = Number(cycleConfig.candidateCount ?? DEFAULT_CANDIDATES_PER_GENERATION);
    const targetCandidatesPerGeneration =
      Number.isInteger(configuredCandidateCount) &&
      configuredCandidateCount >= 6 &&
      configuredCandidateCount <= 48
        ? configuredCandidateCount
        : DEFAULT_CANDIDATES_PER_GENERATION;
    const continuousResearch = cycleConfig.continuousResearch === true;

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
      !['CREATED', 'RUNNING', 'PAUSED'].includes(String(cycle.status))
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

      const lockedUntil = current[0].locked_until
        ? new Date(current[0].locked_until).getTime()
        : 0;

      if (
        current[0].status === 'PAUSED' &&
        Number.isFinite(lockedUntil) &&
        lockedUntil > Date.now()
      ) {
        return response({
          success: true,
          message: 'API 재시도 대기 시간이 남아 있습니다. 예정 시각에 자동으로 이어서 실행합니다.',
          status: 'PAUSED',
          retryAt: new Date(lockedUntil).toISOString(),
          run: current[0],
        });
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

    await sql`
      UPDATE ai_research_cycles
      SET status = 'RUNNING'
      WHERE id = ${cycleId}
        AND status IN ('CREATED', 'PAUSED', 'RUNNING')
    `;

    const run = claimed[0];

    const generation = Number(run.current_generation);
    const maxGenerations = Number(run.max_generations);

    if (
      !Number.isInteger(generation) ||
      !Number.isInteger(maxGenerations) ||
      generation < 1 ||
      maxGenerations < 1 ||
      maxGenerations > 2_000_000_000 ||
      generation > maxGenerations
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
          provider_error = NULL,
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
            provider_error = NULL,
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

    // A generation is incomplete until its configured candidate slots are filled.
    // Evaluate partial batches, then generate only the remaining regime slots.
    if (finalTotal < targetCandidatesPerGeneration) {
      const generated = await callInternalApi(
        origin,
        '/api/ai-research/generate',
        { cycleId, generation },
      );

      await sql`
        UPDATE ai_research_runs
        SET
          current_step = 'GENERATE',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          provider_error = NULL,
          last_heartbeat_at = NOW(),
          locked_until = NULL,
          updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;

      lockAcquired = false;

      return response({
        success: true,
        message: `${generation}세대 후보가 ${finalTotal}개입니다. 부족한 ${targetCandidatesPerGeneration - finalTotal}개를 추가 생성했습니다.`,
        cycleId,
        generation,
        action: 'GENERATE_REMAINDER',
        currentCandidates: finalTotal,
        targetCandidates: targetCandidatesPerGeneration,
        nextStep: 'EVALUATE',
        result: generated,
        status: 'RUNNING',
      });
    }

    // Gemini review is advisory: provider outages must not block deterministic research.
    let generationReviewStatus: 'COMPLETED' | 'UNAVAILABLE' = 'COMPLETED';
    try {
      await callInternalApi(origin, '/api/ai-research/review', { cycleId, generation });
    } catch (reviewError) {
      generationReviewStatus = 'UNAVAILABLE';
      console.warn(
        '[ai-research] Optional Gemini review unavailable; continuing research.',
        reviewError instanceof Error ? reviewError.message : 'Unknown error',
      );
    }

    if (generation < maxGenerations) {
      const nextGeneration = generation + 1;

      await sql`
        UPDATE ai_research_runs
        SET
          current_generation = ${nextGeneration},
          current_step = 'GENERATE',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          provider_error = NULL,
          last_heartbeat_at = NOW(),
          locked_until = NULL,
          updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;

      lockAcquired = false;

      return response({
        success: true,
        message: `${generation}세대 평가 완료. ${nextGeneration}세대로 이동합니다.`,
        cycleId,
        completedGeneration: generation,
        currentGeneration: nextGeneration,
        nextStep: 'GENERATE',
        generationReviewStatus,
        status: 'RUNNING',
      });
    }

    if (continuousResearch) {
      const nextGeneration = generation + 1;
      await sql`
        UPDATE ai_research_runs
        SET
          status = 'RUNNING',
          current_generation = ${nextGeneration},
          max_generations = ${nextGeneration},
          current_step = 'GENERATE',
          completed_at = NULL,
          last_error = NULL,
          provider_error = NULL,
          last_heartbeat_at = NOW(),
          locked_until = NULL,
          updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;
      await sql`
        UPDATE ai_research_cycles
        SET
          status = 'RUNNING',
          completed_at = NULL,
          total_candidates = (
            SELECT COUNT(*)::int FROM ai_strategy_candidates WHERE cycle_id = ${cycleId}
          ),
          completed_candidates = (
            SELECT COUNT(*)::int FROM ai_strategy_candidates
            WHERE cycle_id = ${cycleId} AND status IN ('PASSED', 'REJECTED')
          )
        WHERE id = ${cycleId}
      `;
      lockAcquired = false;
      return response({
        success: true,
        message: `${generation}세대 연구 완료. 지속 연구 모드로 ${nextGeneration}세대를 시작합니다.`,
        cycleId,
        completedGeneration: generation,
        currentGeneration: nextGeneration,
        maxGenerations: nextGeneration,
        nextStep: 'GENERATE',
        status: 'RUNNING',
        continuousResearch: true,
        generationReviewStatus,
      });
    }

    await sql`
      UPDATE ai_research_runs
      SET
        status = 'COMPLETED',
        current_step = 'COMPLETED',
        completed_at = NOW(),
        last_error = NULL,
        provider_error = NULL,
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

    return response({
      success: true,
      message: `${maxGenerations}세대 자동 전략 연구가 완료되었습니다.`,
      cycleId,
      completedGeneration: generation,
      status: 'COMPLETED',
      nextStep: 'FINAL_TEST_REVIEW',
      generationReviewStatus,
    });
  } catch (error) {
    console.error(
      'AI research orchestration error:',
      error,
    );

    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    const retryDelayMs = getProviderRetryDelayMs(errorMessage);

    if (cycleId && lockAcquired) {
      try {
        await sql`
          UPDATE ai_research_runs
          SET
            status = 'PAUSED',
            last_error = ${errorMessage.slice(0, 2000)},
            provider_error = ${errorMessage.slice(0, 2000)},
            attempt_count = attempt_count + 1,
            last_heartbeat_at = NOW(),
            locked_until = CASE
              WHEN ${retryDelayMs}::int IS NULL THEN NULL
              ELSE NOW() + (${retryDelayMs}::int * INTERVAL '1 millisecond')
            END,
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
      try {
        await sql`
          UPDATE ai_research_cycles
          SET status = 'PAUSED'
          WHERE id = ${cycleId}
            AND status <> 'COMPLETED'
        `;
      } catch (cycleStatusError) {
        console.error('AI research cycle pause sync failed:', cycleStatusError);
      }
    }

    if (retryDelayMs !== null) {
      return response({
        success: true,
        message: 'Gemini 제공자 제한 또는 일시 장애가 발생했습니다. 대기 시각을 저장했으며 자동 재시도를 예약했습니다.',
        status: 'PAUSED',
        error: errorMessage,
        retryAt: new Date(Date.now() + retryDelayMs).toISOString(),
        retryDelayMs,
        resumable: true,
      });
    }

    return response(
      {
        success: false,
        message: '자동 연구 단계에서 오류가 발생했습니다.',
        error: errorMessage,
        resumable: true,
      },
      500,
    );
  }
}
