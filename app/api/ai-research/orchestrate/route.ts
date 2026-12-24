
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const MAX_GENERATIONS = 2;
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

    await sql`
      ALTER TABLE ai_research_runs
      ADD COLUMN IF NOT EXISTS retry_after_at TIMESTAMPTZ
    `;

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
        retry_after_at = NULL,
        last_heartbeat_at = NOW(),
        started_at = COALESCE(started_at, NOW()),
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
        AND status IN ('CREATED', 'RUNNING', 'PAUSED')
        AND (
          locked_until IS NULL
          OR locked_until < NOW()
        )
        AND (
          retry_after_at IS NULL
          OR retry_after_at <= NOW()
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
          locked_until,
          retry_after_at
        FROM ai_research_runs
        WHERE cycle_id = ${cycleId}
        LIMIT 1
      `;

      if (current.length === 0) {
        throw new Error(
          '자동 연구 실행 정보를 찾을 수 없습니다.',
        );
      }

      const retryAfterAt = current[0].retry_after_at
        ? new Date(String(current[0].retry_after_at))
        : null;

      if (retryAfterAt && retryAfterAt.getTime() > Date.now()) {
        const retryAfterSeconds = Math.ceil(
          (retryAfterAt.getTime() - Date.now()) / 1000,
        );

        return response(
          {
            success: false,
            message: `Gemini 서버 혼잡으로 연구가 안전하게 일시 중지되었습니다. 약 ${retryAfterSeconds}초 후 다시 실행해 주세요.`,
            error: `Gemini 서버 혼잡으로 연구가 안전하게 일시 중지되었습니다. 약 ${retryAfterSeconds}초 후 다시 실행해 주세요.`,
            retryAfterAt: retryAfterAt.toISOString(),
            retryAfterSeconds,
            resumable: true,
          },
          429,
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
    let maxGenerations = Number(run.max_generations);

    // 기존 5세대 설정으로 생성된 연구도 현재의 2세대 파일럿 제한에 맞춰
    // 진행 중인 데이터는 보존하고 실행 상한만 2세대로 낮춘다.
    if (
      Number.isInteger(generation) &&
      generation >= 1 &&
      generation <= MAX_GENERATIONS &&
      Number.isInteger(maxGenerations) &&
      maxGenerations > MAX_GENERATIONS
    ) {
      await sql`
        UPDATE ai_research_runs
        SET
          max_generations = ${MAX_GENERATIONS},
          updated_at = NOW()
        WHERE cycle_id = ${cycleId}
          AND current_generation <= ${MAX_GENERATIONS}
      `;
      maxGenerations = MAX_GENERATIONS;
    }

    if (
      !Number.isInteger(generation) ||
      !Number.isInteger(maxGenerations) ||
      generation < 1 ||
      generation > MAX_GENERATIONS ||
      maxGenerations !== MAX_GENERATIONS
    ) {
      throw new Error(
        '자동 연구 세대 설정이 올바르지 않습니다. 기존 연구 기록을 보존했으며, 2세대 이내의 연구만 이어서 실행할 수 있습니다.',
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
          retry_after_at = NULL,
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
            retry_after_at = NULL,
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

    if (generation < maxGenerations) {
      const nextGeneration = generation + 1;

      await sql`
        UPDATE ai_research_runs
        SET
          current_generation = ${nextGeneration},
          current_step = 'GENERATE',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          retry_after_at = NULL,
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
        retry_after_at = NULL,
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
      message: '2세대 자동 전략 연구가 완료되었습니다.',
      cycleId,
      completedGeneration: generation,
      status: 'COMPLETED',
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
            retry_after_at = CASE
              WHEN ${
                error instanceof Error &&
                (
                  error.message.includes('Gemini API 오류 (HTTP 503)') ||
                  error.message.includes('Gemini 응답 시간이 초과되었습니다.')
                )
              }
              THEN NOW() + INTERVAL '60 seconds'
              ELSE NULL
            END,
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
