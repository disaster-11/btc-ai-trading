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

async function callFinalValidationApi(
  cycleId: number,
  origin: string,
  path: '/api/ai-research/walk-forward' | '/api/ai-research/test',
): Promise<OrchestratorResult> {
  'use step';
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
    response = await fetch(`${origin}${path}`, {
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
      data: { error: error instanceof Error ? error.message : '최종 검증 서버 연결이 끊겼습니다.' },
    };
  }

  let data: Record<string, unknown>;
  try {
    data = await response.json() as Record<string, unknown>;
  } catch {
    data = { error: '최종 검증 서버가 올바른 JSON 응답을 반환하지 않았습니다.' };
  }
  return { ok: response.ok && data.success === true, httpStatus: response.status, data };
}

async function readIndependentTestEligibility(cycleId: number): Promise<{ eligible: boolean; reason: string }> {
  'use step';
  const sql = getDatabase();
  const rows = await sql`SELECT research_config FROM ai_research_cycles WHERE id = ${cycleId} LIMIT 1`;
  const config = rows[0]?.research_config && typeof rows[0].research_config === 'object' && !Array.isArray(rows[0].research_config)
    ? rows[0].research_config as Record<string, unknown>
    : {};
  const protocol = config.researchProtocol && typeof config.researchProtocol === 'object' && !Array.isArray(config.researchProtocol)
    ? config.researchProtocol as Record<string, unknown>
    : null;

  // Legacy cycles retain their original behavior. New protocol cycles are
  // denied access to the repeatedly observed historical holdout by default.
  if (!protocol) return { eligible: true, reason: 'legacy_cycle_compatibility' };
  if (protocol.independentTestEligible === true) return { eligible: true, reason: 'explicitly_authorized_lockbox' };
  return {
    eligible: false,
    reason: '과거 홀드아웃은 회고용으로만 보존합니다. 새 미래 데이터 lockbox를 동결·승인해야 독립 TEST를 실행할 수 있습니다.',
  };
}

async function runFinalValidation(cycleId: number, origin: string): Promise<Record<string, unknown>> {
  'use workflow';
  const requestFinalValidationApi = async (
    path: '/api/ai-research/walk-forward' | '/api/ai-research/test',
  ): Promise<OrchestratorResult> => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const result = await callFinalValidationApi(cycleId, origin, path);
      if (result.ok) return result;
      const retrySeconds = getTransientRetrySeconds(result);
      if (retrySeconds === null || attempt === 9) {
        throw new Error(typeof result.data.error === 'string' ? result.data.error : '최종 검증 API 호출이 실패했습니다.');
      }
      console.warn('[research-workflow] Retrying transient final-validation failure', {
        cycleId, path, attempt: attempt + 1, retrySeconds,
      });
      await sleep(`${retrySeconds}s`);
    }
    throw new Error('최종 검증 재시도 한도에 도달했습니다.');
  };

  let walkForwardEvaluated = 0;
  let walkForwardPassed = 0;
  let walkForwardRejected = 0;
  let walkForwardBatches = 0;

  for (let batch = 0; batch < 10; batch += 1) {
    const result = await requestFinalValidationApi('/api/ai-research/walk-forward');
    if (!result.ok) {
      throw new Error(typeof result.data.error === 'string' ? result.data.error : 'WALK-FORWARD 검증이 실패했습니다.');
    }
    const summary = result.data.summary && typeof result.data.summary === 'object'
      ? result.data.summary as Record<string, unknown>
      : {};
    if (result.data.reusedExistingResults === true) {
      walkForwardEvaluated = Number(summary.evaluated ?? 0);
      walkForwardPassed = Number(summary.passed ?? 0);
      walkForwardRejected = Number(summary.rejected ?? 0);
    } else {
      walkForwardEvaluated += Number(summary.evaluated ?? 0);
      walkForwardPassed += Number(summary.passed ?? 0);
      walkForwardRejected += Number(summary.rejected ?? 0);
    }
    walkForwardBatches += 1;
    if (result.data.hasMore !== true) break;
    if (batch === 9) throw new Error('WALK-FORWARD 배치 안전 한도에 도달했습니다.');
  }

  let testEvaluated = 0;
  let testPassed = 0;
  let testRejected = 0;
  let testBatches = 0;
  const testEligibility = await readIndependentTestEligibility(cycleId);
  if (walkForwardPassed > 0 && testEligibility.eligible) {
    for (let batch = 0; batch < 10; batch += 1) {
      const result = await requestFinalValidationApi('/api/ai-research/test');
      if (!result.ok) {
        throw new Error(typeof result.data.error === 'string' ? result.data.error : '독립 TEST 검증이 실패했습니다.');
      }
      const summary = result.data.summary && typeof result.data.summary === 'object'
        ? result.data.summary as Record<string, unknown>
        : {};
      if (result.data.reusedExistingResults === true) {
        testEvaluated = Number(summary.evaluated ?? 0);
        testPassed = Number(summary.passed ?? 0);
        testRejected = Number(summary.rejected ?? 0);
      } else {
        testEvaluated += Number(summary.evaluated ?? 0);
        testPassed += Number(summary.passed ?? 0);
        testRejected += Number(summary.rejected ?? 0);
      }
      testBatches += 1;
      if (result.data.hasMore !== true) break;
      if (batch === 9) throw new Error('독립 TEST 배치 안전 한도에 도달했습니다.');
    }
  }

  const finalSummary = {
    status: 'COMPLETED',
    walkForward: {
      evaluated: walkForwardEvaluated,
      passed: walkForwardPassed,
      rejected: walkForwardRejected,
      batches: walkForwardBatches,
    },
    independentTest: {
      evaluated: testEvaluated,
      passed: testPassed,
      rejected: testRejected,
      batches: testBatches,
      skippedReason: walkForwardPassed === 0
        ? 'WALK-FORWARD 통과 후보가 없어 독립 TEST 대상이 없습니다.'
        : testEligibility.eligible ? null : testEligibility.reason,
      eligible: testEligibility.eligible,
    },
  };
  console.log('[research-workflow] Final validation completed', { cycleId, ...finalSummary });
  return finalSummary;
}

async function finishResearchAfterValidation(
  cycleId: number,
  origin: string,
  generation?: number,
) {
  'use workflow';
  try {
    const finalValidation = await runFinalValidation(cycleId, origin);
    return await finishWithStatus(cycleId, {
      status: 'COMPLETED',
      cycleId,
      ...(generation === undefined ? {} : { generation }),
      finalValidation,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : '최종 검증 중 알 수 없는 오류가 발생했습니다.';
    console.error('[research-workflow] Final validation failed', { cycleId, reason });
    return await finishWithStatus(cycleId, {
      status: 'FAILED',
      cycleId,
      error: `최종 검증 실패: ${reason}`,
    });
  }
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

export async function runAIResearchInBackground(cycleId: number, origin: string) {
  'use workflow';

  console.log('[research-workflow] Started durable research', { cycleId });

  let consecutiveTransportFailures = 0;
  for (let iteration = 0; iteration < 1200; iteration += 1) {
    let state = await readResearchRunState(cycleId);

    if (state?.status === 'COMPLETED') {
      return await finishResearchAfterValidation(cycleId, origin, state.generation);
    }

    if (state?.status === 'FAILED') {
      return await finishWithStatus(cycleId, { status: 'FAILED', cycleId, error: state.lastError });
    }

    if (state?.status === 'PAUSED') {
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
        return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: state.lastError });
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
        return await finishResearchAfterValidation(cycleId, origin, state.generation);
      }

      const waitSeconds = secondsUntil(state?.lockedUntil ?? null);
      if (state?.status === 'PAUSED' && state.lockedUntil) {
        if (waitSeconds > 0) await sleep(`${waitSeconds}s`);
        continue;
      }

      if (state?.status === 'PAUSED') {
        return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: state.lastError ?? result.data.error });
      }

      const retrySeconds = getTransientRetrySeconds(result);
      if (retrySeconds !== null && consecutiveTransportFailures < 100) {
        consecutiveTransportFailures += 1;
        const backoffSeconds = 60;
        console.warn('[research-workflow] Temporary orchestration failure; keeping the one-click workflow alive.', {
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

    if (result.data.status === 'COMPLETED') {
      return await finishResearchAfterValidation(cycleId, origin);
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

    await sleep('2s');
  }

  const safetyMessage = '안전 제한인 1,200회 단계 호출에 도달했습니다. 상태를 확인한 뒤 이어서 실행해 주세요.';
  await markResearchPaused(cycleId, safetyMessage);
  return await finishWithStatus(cycleId, { status: 'PAUSED', cycleId, error: safetyMessage });
}
