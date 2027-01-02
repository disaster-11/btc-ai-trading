import { sleep } from 'workflow';
import { getDatabase } from '../lib/db';
import { extractGeminiFinalText, requestGeminiWithFallback } from '../lib/gemini-provider';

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

async function analyzeCompletedCycle(cycleId: number, statusData: Record<string, unknown>): Promise<Record<string, unknown>> {
  'use step';
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY가 없어 자동 연구 분석을 수행할 수 없습니다.');

  const rawEvaluations = Array.isArray(statusData.evaluations) ? statusData.evaluations : [];
  // Independent TEST is a locked final assessment and must never feed research adaptation.
  const researchEvaluations = rawEvaluations.filter((item) => {
    const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    return !/TEST/i.test(String(row.dataset_role ?? ''));
  });
  const reviews = Array.isArray(statusData.reviews) ? statusData.reviews.slice(-12) : [];
  const candidateStatus = statusData.candidates && typeof statusData.candidates === 'object'
    ? statusData.candidates as Record<string, unknown>
    : {};
  // Candidate status is updated by final TEST, so only expose the total count to learning.
  // TRAIN/VALIDATION evidence is supplied separately; TEST-derived PASSED/REJECTED counts stay hidden.
  const candidates = { total: Number(candidateStatus.total ?? 0) };
  const cycle = statusData.cycle && typeof statusData.cycle === 'object' ? statusData.cycle : {};
  const run = statusData.run && typeof statusData.run === 'object' ? statusData.run : {};

  const prompt = `
너는 BTC-USDT 퀀트 연구 책임자다. 완료된 연구 사이클의 근거를 분석하고 다음 연구를 설계한다.
반드시 JSON 객체만 반환한다. 관측되지 않은 사실이나 지표를 만들지 않는다.
독립 TEST 데이터는 입력에서 제외되어 있으며, TEST 성과를 추측하거나 학습에 사용하지 않는다.
TRAIN과 VALIDATION은 서로 구분하고, VALIDATION 성과를 확정적인 미래 성과로 표현하지 않는다.
통과 전략이 없어도 사이클은 정상 완료될 수 있다. 성과가 나쁘면 억지로 통과 전략을 만들지 않는다.
코드 변경은 연구 후보 생성/평가/분석 로직에만 한정한다. DB 스키마, 인증, 비밀키, 주문 실행, 리스크 한도, 배포 권한은 수정 대상으로 제안하지 않는다.
과적합, 데이터 누수, 미래 참조, 표본 부족, 거래비용, 슬리피지, 레짐 오분류와 전환 지연을 점검한다.
다음 연구는 기존 실패를 단순히 숫자만 바꾸어 반복하지 말고, 검증 가능한 새로운 가설을 제시한다.

출력 JSON 스키마:
{
  "overallAssessment": "핵심 평가",
  "findings": ["근거가 있는 관찰"],
  "rootCauses": [{"problem":"문제","evidence":"관측 근거","confidence":"HIGH|MEDIUM|LOW"}],
  "nextHypotheses": [{"hypothesis":"가설","targetRegime":"UPTREND|DOWNTREND|SIDEWAYS|MIXED","reason":"이유","falsification":"기각 조건"}],
  "researchCodeChangePlan": [{"area":"허용된 연구 코드 영역","problem":"현재 문제","proposedChange":"수정 방향","expectedEffect":"기대 효과","risk":"부작용 및 위험","testRequirements":["필수 테스트"]}],
  "doNotChange": ["보호 영역"],
  "dataGaps": ["추가 확인이 필요한 데이터"],
  "decision": "CONTINUE|PAUSE",
  "decisionReason": "판단 근거"
}

연구 사이클 데이터:
${JSON.stringify({cycle,run,candidates,evaluations:researchEvaluations,reviews}).slice(0, 26000)}
`;

  const response = await requestGeminiWithFallback(apiKey, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'LOW' } },
  }, String(cycleId), 120_000);

  const extracted = extractGeminiFinalText(response.responseText);
  let parsed: unknown;
  try { parsed = JSON.parse(extracted.text); } catch { throw new Error('Gemini 자동 분석 결과가 유효한 JSON이 아닙니다.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Gemini 자동 분석 결과의 구조가 올바르지 않습니다.');
  const report = parsed as Record<string, unknown>;
  if (typeof report.overallAssessment !== 'string' || !Array.isArray(report.nextHypotheses) ||
      !Array.isArray(report.researchCodeChangePlan) || !['CONTINUE', 'PAUSE'].includes(String(report.decision))) {
    throw new Error('Gemini 자동 분석 결과에 필수 항목이 누락되었습니다.');
  }
  return {
    ...report, sourceCycleId: cycleId, analyzedAt: new Date().toISOString(), model: response.model,
    testDataExcluded: true, codeChangesApplied: false,
    note: '분석 및 수정 계획은 저장되지만, 런타임 GitHub 쓰기 자격 증명과 독립 코드 검증 게이트가 연결되기 전까지 소스 코드는 변경하지 않습니다.',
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
      const priorBackground = prior.data.backgroundRun && typeof prior.data.backgroundRun === 'object' ? prior.data.backgroundRun as Record<string, unknown> : {};
      const priorStatus = String(priorBackground.status ?? priorRun.status ?? '');
      if (prior.ok && priorStatus === 'COMPLETED') {
        learning = summarizeReviews(prior.data.reviews, cycleId);
        try {
          const analysis = await analyzeCompletedCycle(cycleId, prior.data);
          learning = { ...learning, autonomousAnalysis: analysis };
          await saveCycleLearning(cycleId, learning);
          if (analysis.decision === 'PAUSE') {
            const reason = typeof analysis.decisionReason === 'string' ? analysis.decisionReason : 'AI 분석 결과 다음 사이클 진행을 보류했습니다.';
            await setManagerStatus('PAUSED', reason);
            return { status: 'PAUSED', cycleId, analysis };
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : '자동 분석 실패';
          await setManagerStatus('PAUSED', reason);
          return { status: 'PAUSED', cycleId, error: reason };
        }
        cycleId = await createNextCycle(origin, manager.timeframe, cycleId, learning);
      }
      if (prior.ok && ['FAILED', 'PAUSED'].includes(priorStatus)) {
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
      const background = status.data.backgroundRun && typeof status.data.backgroundRun === 'object' ? status.data.backgroundRun as Record<string, unknown> : {};
      terminalStatus = String(background.status ?? run.status ?? cycle.status ?? '');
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
    try {
      const analysis = await analyzeCompletedCycle(cycleId, finalStatus);
      learning = { ...learning, autonomousAnalysis: analysis };
      await saveCycleLearning(cycleId, learning);
      if (analysis.decision === 'PAUSE') { const reason = typeof analysis.decisionReason === 'string' ? analysis.decisionReason : 'AI 분석 결과 다음 사이클 진행을 보류했습니다.'; await setManagerStatus('PAUSED', reason); return { status: 'PAUSED', cycleId, analysis }; }
    } catch (error) { const reason = error instanceof Error ? error.message : '자동 분석 실패'; await setManagerStatus('PAUSED', reason); return { status: 'PAUSED', cycleId, error: reason }; }
    const afterCycle = await readManagerState();
    if (!afterCycle || afterCycle.status !== 'RUNNING') return { status: afterCycle?.status ?? 'STOPPED', cycleId };

    const nextCycleId = await createNextCycle(origin, manager.timeframe, cycleId, learning);
    console.log('[continuous-research] Previous cycle reviewed; next cycle created', { previousCycleId: cycleId, nextCycleId });
    // The next loop starts the new cycle. The current cycle is never extended indefinitely.
  }
}
