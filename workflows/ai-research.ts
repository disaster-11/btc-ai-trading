import { sleep } from 'workflow';
import { getDatabase } from '../lib/db';

type ResearchRunState = {
  status: string;
  lockedUntil: string | null;
  lastError: string | null;
  generation: number;
  step: string;
};

type OrchestratorResult = {
  ok: boolean;
  httpStatus: number;
  data: Record<string, unknown>;
};

async function readResearchRunState(cycleId: number): Promise<ResearchRunState | null> {
  'use step';
  console.log('[research-workflow] Reading persisted research state', { cycleId });

  const sql = getDatabase();
  const rows = await sql`
    SELECT status, locked_until, last_error, current_generation, current_step
    FROM ai_research_runs
    WHERE cycle_id = ${cycleId}
    LIMIT 1
  `;

  if (rows.length === 0) return null;

  return {
    status: String(rows[0].status),
    lockedUntil: rows[0].locked_until
      ? new Date(rows[0].locked_until).toISOString()
      : null,
    lastError: rows[0].last_error === null ? null : String(rows[0].last_error),
    generation: Number(rows[0].current_generation ?? 0),
    step: String(rows[0].current_step ?? ''),
  };
}

async function advanceResearchOneStep(
  cycleId: number,
  origin: string,
): Promise<OrchestratorResult> {
  'use step';
  console.log('[research-workflow] Advancing research', { cycleId });

  const signingSecret = process.env.MARKET_SIGNING_SECRET;
  if (!signingSecret) throw new Error('MARKET_SIGNING_SECRET 환경변수가 설정되지 않았습니다.');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-research-internal': signingSecret,
  };

  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    headers['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  }

  let response: Response;
  try {
    response = await fetch(`${origin}/api/ai-research/orchestrate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cycleId }),
      cache: 'no-store',
      signal: AbortSignal.timeout(170_000),
    });
  } catch (error) {
    return {
      ok: false,
      httpStatus: 0,
      data: { error: error instanceof Error ? error.message : '연구 실행 서버 연결이 끊겼습니다.' },
    };
  }

  let data: Record<string, unknown>;
  try {
    data = await response.json() as Record<string, unknown>;
  } catch {
    data = { error: '연구 실행 서버가 올바른 JSON 응답을 반환하지 않았습니다.' };
  }

  return { ok: response.ok && data.success === true, httpStatus: response.status, data };
}

async function markResearchPaused(cycleId: number, reason: string): Promise<void> {
  'use step';
  console.warn('[research-workflow] Pausing after safety iteration limit', { cycleId, reason });

  const sql = getDatabase();
  await sql`
    UPDATE ai_research_runs
    SET
      status = 'PAUSED',
      locked_until = NULL,
      last_error = ${reason},
      last_heartbeat_at = NOW(),
      updated_at = NOW()
    WHERE cycle_id = ${cycleId}
      AND status IN ('CREATED', 'RUNNING')
  `;
}

async function finishWorkflow(cycleId: number, status: string) {
  'use step';
  const sql = getDatabase();
  await sql`
    UPDATE ai_research_background_runs
    SET status = ${status}, updated_at = NOW()
    WHERE cycle_id = ${String(cycleId)}
  `;
  // Keep the user-facing research cycle in sync with the authoritative run row.
  await sql`
    UPDATE ai_research_cycles
    SET
      status = ${status},
      completed_at = CASE
        WHEN ${status} = 'COMPLETED' THEN COALESCE(completed_at, NOW())
        ELSE completed_at
      END
    WHERE id = ${cycleId}
  `;
}

async function finishWithStatus<T extends { status: string }>(cycleId: number, result: T): Promise<T> {
  'use step';
  await finishWorkflow(cycleId, result.status);
  return result;
}

function secondsUntil(timestamp: string | null): number {
  if (!timestamp) return 0;
  const value = Date.parse(timestamp);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.ceil((value - Date.now()) / 1000));
}

function getTransientRetrySeconds(result: OrchestratorResult): number | null {
  const message = [
    result.data.error,
    result.data.message,
  ].filter((value): value is string => typeof value === 'string').join(' ');
  // Daily quota exhaustion is not transient. Wait for the provider's reset
  // and require a deliberate resume rather than repeatedly consuming requests.
  if (/generate_content_free_tier_requests|requests?.{0,30}per.?day|daily.{0,30}(quota|limit)|quota.{0,30}resets?|free.?tier.{0,30}(quota|limit)/i.test(message)) {
    return null;
  }
  if (result.httpStatus === 503) return 60;
  if ([408, 425, 429, 500, 502, 504].includes(result.httpStatus)) return 60;
  if (result.httpStatus === 0 || /fetch failed|ECONNRESET|network|socket hang up|timed? out|AbortError/i.test(message)) return 60;
  return null;
}

const MAX_DUPLICATE_GENERATION_RETRIES = 3;
const MAX_CONSECUTIVE_TRANSPORT_FAILURES = 12;

function isDuplicateGenerationExhaustion(message: string | null): boolean {
  return Boolean(message?.includes('검증 및 중복 검사를 통과한 전략 후보가 없습니다.'));
}

export async function runAIResearchInBackground(cycleId: number, origin: string) {
  'use workflow';

  console.log('[research-workflow] Started durable research', { cycleId });

  let consecutiveTransportFailures = 0;
  let duplicateGenerationRetryCount = 0;
  let bypassPausedGateOnce = false;

  while (true) {
    let state = await readResearchRunState(cycleId);

    if (state?.status === 'COMPLETED') {
      return await finishWithStatus(cycleId, { status: 'COMPLETED', cycleId, generation: state.generation });
    }

    if (state?.status === 'FAILED') {
      return await finishWithStatus(cycleId, { status: 'FAILED', cycleId, error: state.lastError });
    }

    if (state?.status === 'PAUSED') {
      if (state.lastError?.startsWith('사용자가 백그라운드 연구를 일시 중지했습니다')) {
        return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: state.lastError });
      }
      const waitSeconds = secondsUntil(state.lockedUntil);
      if (waitSeconds > 0) {
        console.log('[research-workflow] Waiting for provider cooldown', { cycleId, waitSeconds });
        await sleep(`${waitSeconds}s`);
        continue;
      }

      // A non-null lock timestamp that has expired represents a provider
      // cooldown that is ready to retry. A null lock means manual pause or
      // a non-retryable error and must remain stopped.
      if (!state.lockedUntil) {
        if (bypassPausedGateOnce) {
          // The previous iteration already waited and explicitly scheduled a bounded retry.
          bypassPausedGateOnce = false;
        } else {
          return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: state.lastError });
        }
      }
    }

    // A previous browser session or an interrupted request may still own the DB lock.
    if (state?.status === 'RUNNING') {
      const waitSeconds = secondsUntil(state.lockedUntil);
      if (waitSeconds > 0) {
        await sleep(`${Math.min(waitSeconds, 60)}s`);
        continue;
      }
    }

    const result = await advanceResearchOneStep(cycleId, origin);

    if (!result.ok) {
      state = await readResearchRunState(cycleId);
      if (state?.status === 'COMPLETED') {
        return await finishWithStatus(cycleId, { status: 'COMPLETED', cycleId, generation: state.generation });
      }

      const waitSeconds = secondsUntil(state?.lockedUntil ?? null);
      if (state?.status === 'PAUSED' && state.lockedUntil) {
        if (waitSeconds > 0) await sleep(`${waitSeconds}s`);
        continue;
      }

      if (state?.status === 'PAUSED') {
        const pauseReason = state.lastError ?? (typeof result.data.error === 'string' ? result.data.error : null);
        if (
          isDuplicateGenerationExhaustion(pauseReason)
        ) {
          duplicateGenerationRetryCount += 1;
          if (duplicateGenerationRetryCount > MAX_DUPLICATE_GENERATION_RETRIES) {
            return await finishWithStatus(cycleId, {
              status: 'PAUSED',
              cycleId,
              error: `신규 전략 후보 생성이 ${MAX_DUPLICATE_GENERATION_RETRIES}회 연속 실패했습니다. 중복 진단을 검토한 뒤 연구 가설을 수정해야 합니다.`,
            });
          }
          bypassPausedGateOnce = true;
          console.warn('[research-workflow] No novel candidate was accepted; retrying generation with persisted duplicate diagnostics.', {
            cycleId,
            retry: duplicateGenerationRetryCount,
            maxRetries: MAX_DUPLICATE_GENERATION_RETRIES,
          });
          await sleep(duplicateGenerationRetryCount <= 2 ? '30s' : '5m');
          continue;
        }

        // A PAUSED run without an active provider cooldown is not automatically
        // recoverable. Stop rather than retrying configuration, validation,
        // authorization, or unknown failures indefinitely.
        return await finishWithStatus(cycleId, {
          status: 'PAUSED',
          cycleId,
          error: pauseReason ?? '연구가 일시 중지되었습니다. 원인을 확인한 뒤 재개해 주세요.',
        });
      }

      const retrySeconds = getTransientRetrySeconds(result);
      if (retrySeconds !== null) {
        consecutiveTransportFailures += 1;
        if (consecutiveTransportFailures > MAX_CONSECUTIVE_TRANSPORT_FAILURES) {
          const reason = '일시적인 서버·네트워크 오류가 연속 12회 발생해 자동 연구를 안전하게 일시 중지했습니다.';
          await markResearchPaused(cycleId, reason);
          return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: reason });
        }
        const backoffSeconds = Math.min(60 * consecutiveTransportFailures, 10 * 60);
        console.warn('[research-workflow] Temporary orchestration failure; bounded retry with backoff.', {
          cycleId, httpStatus: result.httpStatus, consecutiveTransportFailures, backoffSeconds,
        });
        await sleep(`${backoffSeconds}s`);
        continue;
      }

      if (result.httpStatus === 409 && state?.status === 'RUNNING') {
        await sleep('10s');
        continue;
      }

      return await finishWithStatus(cycleId, {
        status: 'FAILED',
        cycleId,
        error: typeof result.data.error === 'string'
          ? result.data.error
          : '연구 실행 단계가 실패했습니다.',
      });
    }

    consecutiveTransportFailures = 0;
    // A successful orchestration step proves the candidate-generation retry recovered.
    duplicateGenerationRetryCount = 0;
    bypassPausedGateOnce = false;

    if (result.data.status === 'COMPLETED') {
      return await finishWithStatus(cycleId, { status: 'COMPLETED', cycleId });
    }

    // A retryable Gemini error is persisted as PAUSED + locked_until by the
    // orchestrator. The durable sleep survives browser closure and deployments.
    state = await readResearchRunState(cycleId);
    if (state?.status === 'PAUSED') {
      const waitSeconds = secondsUntil(state.lockedUntil);
      if (waitSeconds > 0) {
        await sleep(`${waitSeconds}s`);
        continue;
      }
      return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: state.lastError });
    }

    await sleep('30s');
  }
}
