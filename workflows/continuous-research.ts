import { sleep } from 'workflow';
import { getDatabase } from '../lib/db';

type ManagerState = { status: string; currentCycleId: number | null; timeframe: string; preferredModel: string };
type ApiResult = { ok: boolean; status: number; data: Record<string, unknown> };

async function readManagerState(): Promise<ManagerState | null> {
  'use step';
  const sql = getDatabase();
  const rows = await sql`SELECT status, current_cycle_id, timeframe, preferred_model FROM ai_research_continuous_manager WHERE id = 1 LIMIT 1`;
  if (!rows.length) return null;
  return {
    status: String(rows[0].status),
    currentCycleId: rows[0].current_cycle_id == null ? null : Number(rows[0].current_cycle_id),
    timeframe: String(rows[0].timeframe),
    preferredModel: String(rows[0].preferred_model),
  };
}

async function callApi(origin: string, path: string, method: 'GET' | 'POST', body?: Record<string, unknown>): Promise<ApiResult> {
  'use step';
  const secret = process.env.MARKET_SIGNING_SECRET;
  if (!secret) throw new Error('MARKET_SIGNING_SECRET 환경변수가 없습니다.');
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-research-internal': secret,
      ...(process.env.VERCEL_AUTOMATION_BYPASS_SECRET ? { 'x-vercel-protection-bypass': process.env.VERCEL_AUTOMATION_BYPASS_SECRET } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(170_000),
  });
  let data: Record<string, unknown> = {};
  try { data = await response.json() as Record<string, unknown>; } catch { data = { error: 'JSON 응답을 읽지 못했습니다.' }; }
  return { ok: response.ok && data.success !== false, status: response.status, data };
}

async function createNextCycle(origin: string, timeframe: string, previousCycleId: number | null, learning: Record<string, unknown> | null): Promise<number> {
  'use step';
  const result = await callApi(origin, '/api/ai-research/cycles', 'POST', {
    cycleName: `Autonomous BTC Research ${new Date().toISOString()} `,
    instrument: 'BTC-USDT',
    timeframe,
    researchConfig: learning ? { continuousResearchContext: learning } : {},
  });
  if (!result.ok || !result.data.cycle || typeof result.data.cycle !== 'object') {
    throw new Error(typeof result.data.error === 'string' ? result.data.error : '다음 연구 사이클 생성에 실패했습니다.');
  }
  const cycle = result.data.cycle as Record<string, unknown>;
  const cycleId = Number(cycle.id);
  if (!Number.isSafeInteger(cycleId) || cycleId <= 0 || cycleId === previousCycleId) throw new Error('새 연구 사이클 ID가 올바르지 않습니다.');
  const sql = getDatabase();
  await sql`UPDATE ai_research_continuous_manager SET current_cycle_id = ${cycleId}, updated_at = NOW() WHERE id = 1 AND status = 'RUNNING'`;
  return cycleId;
}

function summarizeReviews(value: unknown, cycleId: number): Record<string, unknown> {
  const reviews = Array.isArray(value) ? value : [];
  const summaries = reviews.slice(-12).map((item) => {
    const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const review = row.review && typeof row.review === 'object' ? row.review as Record<string, unknown> : {};
    return {
      generation: Number(row.generation ?? review.generation ?? 0),
      overall: typeof review.overall === 'string' ? review.overall.slice(0, 600) : null,
      commonFailures: Array.isArray(review.commonFailures) ? review.commonFailures.filter((x): x is string => typeof x === 'string').slice(0, 8) : [],
      nextGeneration: Array.isArray(review.nextGeneration) ? review.nextGeneration.filter((x): x is string => typeof x === 'string').slice(0, 8) : [],
      keepPrinciples: Array.isArray(review.keepPrinciples) ? review.keepPrinciples.filter((x): x is string => typeof x === 'string').slice(0, 8) : [],
      ranking: Array.isArray(review.ranking) ? review.ranking.slice(0, 6) : [],
    };
  });
  return {
    sourceCycleId: cycleId,
    completedAt: new Date().toISOString(),
    reviews: summaries,
    instruction: '이전 사이클의 관측된 실패 원인과 검증 결과를 다음 후보 가설 설계에 반영한다. TRAIN/VALIDATION 결과를 독립 TEST 통과로 간주하지 않는다.',
  };
}

async function saveCycleLearning(cycleId: number, learning: Record<string, unknown>): Promise<void> {
  'use step';
  const sql = getDatabase();
  await sql`UPDATE ai_research_continuous_manager SET last_analysis = ${JSON.stringify(learning)}::jsonb, updated_at = NOW() WHERE id = 1`;
  await sql`UPDATE ai_research_cycles SET research_config = jsonb_set(COALESCE(research_config, '{}'::jsonb), '{continuousManagerAnalysis}', ${JSON.stringify(learning)}::jsonb, true) WHERE id = ${cycleId}`;
}

async function setManagerStatus(status: string, error: string | null = null): Promise<void> {
  'use step';
  const sql = getDatabase();
  await sql`UPDATE ai_research_continuous_manager SET status = ${status}, last_error = ${error}, updated_at = NOW() WHERE id = 1`;
}

export async function runContinuousResearchManager(origin: string) {
  'use workflow';
  console.log('[continuous-research] Durable cycle manager started');
  let learning: Record<string, unknown> | null = null;
  let previousCycleId: number | null = null;

  while (true) {
    const manager = await readManagerState();
    if (!manager || manager.status !== 'RUNNING') return { status: manager?.status ?? 'STOPPED' };
    previousCycleId = manager.currentCycleId;

    let cycleId = previousCycleId;
    if (cycleId) {
      const prior = await callApi(origin, `/api/ai-research/status?cycleId=${cycleId}`, 'GET');
      const priorRun = prior.data.run && typeof prior.data.run === 'object' ? prior.data.run as Record<string, unknown> : {};
      if (prior.ok && String(priorRun.status ?? '') === 'COMPLETED') {
        learning = summarizeReviews(prior.data.reviews, cycleId);
        await saveCycleLearning(cycleId, learning);
        cycleId = await createNextCycle(origin, manager.timeframe, cycleId, learning);
      }
      if (prior.ok && ['FAILED', 'PAUSED'].includes(String(priorRun.status ?? ''))) {
        const reason = typeof priorRun.last_error === 'string' ? priorRun.last_error : '이전 연구 사이클이 중지 상태입니다.';
        await setManagerStatus('PAUSED', reason);
        return { status: 'PAUSED', cycleId, error: reason };
      }
    }
    if (!cycleId) {
      cycleId = await createNextCycle(origin, manager.timeframe, null, learning);
    }

    const start = await callApi(origin, '/api/ai-research/background', 'POST', { cycleId, preferredModel: manager.preferredModel });
    if (!start.ok) {
      await setManagerStatus('PAUSED', typeof start.data.error === 'string' ? start.data.error : '연구 사이클 시작 실패');
      return { status: 'PAUSED', cycleId };
    }

    let terminalStatus = '';
    let finalStatus: Record<string, unknown> | null = null;
    while (true) {
      const currentManager = await readManagerState();
      if (!currentManager || currentManager.status !== 'RUNNING') return { status: currentManager?.status ?? 'STOPPED', cycleId };
      const status = await callApi(origin, `/api/ai-research/status?cycleId=${cycleId}`, 'GET');
      if (!status.ok) {
        await sleep('60s');
        continue;
      }
      const cycle = status.data.cycle && typeof status.data.cycle === 'object' ? status.data.cycle as Record<string, unknown> : {};
      const run = status.data.run && typeof status.data.run === 'object' ? status.data.run as Record<string, unknown> : {};
      terminalStatus = String(run.status ?? cycle.status ?? '');
      if (terminalStatus === 'COMPLETED' || terminalStatus === 'FAILED' || terminalStatus === 'PAUSED') {
        finalStatus = status.data;
        break;
      }
      await sleep('30s');
    }

    if (terminalStatus !== 'COMPLETED' || !finalStatus) {
      const run = finalStatus?.run && typeof finalStatus.run === 'object' ? finalStatus.run as Record<string, unknown> : {};
      const reason = typeof run.last_error === 'string' ? run.last_error : `연구 사이클 ${cycleId}가 ${terminalStatus} 상태로 종료되었습니다.`;
      await setManagerStatus('PAUSED', reason);
      return { status: 'PAUSED', cycleId, error: reason };
    }

    learning = summarizeReviews(finalStatus.reviews, cycleId);
    await saveCycleLearning(cycleId, learning);
    const afterCycle = await readManagerState();
    if (!afterCycle || afterCycle.status !== 'RUNNING') return { status: afterCycle?.status ?? 'STOPPED', cycleId };

    const nextCycleId = await createNextCycle(origin, manager.timeframe, cycleId, learning);
    console.log('[continuous-research] Previous cycle reviewed; next cycle created', { previousCycleId: cycleId, nextCycleId });
    // The next loop starts the new cycle. The current cycle is never extended indefinitely.
  }
}
