import { getDatabase } from './db';
import { getGeminiModelCooldowns, getGeminiRequestLimit } from './gemini-usage';

export const RESEARCH_GEMINI_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

export type GeminiResearchPreflight = {
  ready: boolean;
  cycleId: number;
  runStatus: string;
  currentStep: string;
  requestCount: number;
  requestLimit: number;
  remainingCalls: number;
  preferredModel: string;
  apiKeyConfigured: boolean;
  models: { model: string; state: 'AVAILABLE_TO_TRY' | 'COOLDOWN'; reason: string | null; cooldownUntil: string | null; dailyQuota: boolean }[];
  blockers: string[];
  warnings: string[];
  checkedAt: string;
};

export async function getGeminiResearchPreflight(
  cycleId: number,
  requestedPreferredModel?: string,
): Promise<GeminiResearchPreflight> {
  const sql = getDatabase();
  const [cycleRows, runRows] = await Promise.all([
    sql`SELECT id, status FROM ai_research_cycles WHERE id = ${cycleId} LIMIT 1`,
    sql`SELECT status, current_step, locked_until FROM ai_research_runs WHERE cycle_id = ${cycleId} LIMIT 1`,
  ]);

  if (!cycleRows.length) throw new Error('해당 연구 사이클을 찾을 수 없습니다.');

  const run = runRows[0] ?? null;
  const cycleStatus = String(cycleRows[0].status);
  const runStatus = String(run?.status ?? 'NOT_STARTED');
  const currentStep = String(run?.current_step ?? 'NOT_STARTED');
  const lockedUntil = run?.locked_until ? new Date(run.locked_until).toISOString() : null;

  let requestCount = 0;
  try {
    const usageRows = await sql`SELECT request_count FROM ai_research_gemini_usage WHERE cycle_id = ${String(cycleId)} LIMIT 1`;
    requestCount = Number(usageRows[0]?.request_count ?? 0);
  } catch {
    // No Gemini usage table means no tracked requests yet.
  }

  const requestLimit = await getGeminiRequestLimit(String(cycleId));
  const remainingCalls = Number.MAX_SAFE_INTEGER;
  const cooldowns = await getGeminiModelCooldowns(String(cycleId));

  let savedPreferred = '';
  try {
    const preferenceRows = await sql`SELECT preferred_model FROM ai_research_model_preferences WHERE cycle_id = ${String(cycleId)} LIMIT 1`;
    savedPreferred = String(preferenceRows[0]?.preferred_model ?? '');
  } catch {
    // Older cycles may not have model preference rows.
  }

  const preferredModel = RESEARCH_GEMINI_MODELS.includes(requestedPreferredModel as typeof RESEARCH_GEMINI_MODELS[number])
    ? requestedPreferredModel as string
    : RESEARCH_GEMINI_MODELS.includes(savedPreferred as typeof RESEARCH_GEMINI_MODELS[number])
      ? savedPreferred
      : 'gemini-3.5-flash-lite';
  const configured = process.env.GEMINI_RESEARCH_MODELS
    ?.split(',')
    .map((model) => model.trim())
    .filter((model) => (RESEARCH_GEMINI_MODELS as readonly string[]).includes(model));
  const configuredModels = [...new Set([...(configured?.length ? configured : [...RESEARCH_GEMINI_MODELS]), 'gemini-3.8-flash'])];
  // Only the explicitly selected model may be called. Never present other
  // providers as fallbacks when the provider adapter is configured for one model.
  const selectedModelConfigured = configuredModels.includes(preferredModel);
  const orderedModels = selectedModelConfigured ? [preferredModel] : [];
  const cooldownByModel = new Map(cooldowns.map((item) => [item.model, item]));
  const models = orderedModels.map((model) => {
    const cooldown = cooldownByModel.get(model);
    return {
      model,
      state: cooldown ? 'COOLDOWN' as const : 'AVAILABLE_TO_TRY' as const,
      reason: cooldown?.reason ?? null,
      cooldownUntil: cooldown?.cooldownUntil ?? null,
      dailyQuota: cooldown?.dailyQuota ?? false,
    };
  });

  const blockers: string[] = [];
  const warnings: string[] = [];
  const apiKeyConfigured = Boolean(process.env.GEMINI_API_KEY);

  // A newly created cycle legitimately has no ai_research_runs row yet.
  // The background workflow creates that row when it initializes the first generation.
  // Only treat a missing run as an error after the cycle has left CREATED.
  if (!run && cycleStatus !== 'CREATED') blockers.push('연구 실행 정보(ai_research_runs)를 찾을 수 없습니다.');
  if (['COMPLETED', 'FAILED'].includes(runStatus) || ['COMPLETED', 'FAILED'].includes(cycleStatus)) {
    blockers.push('이미 완료되었거나 실패로 종료된 연구입니다.');
  }
  if (runStatus === 'RUNNING' && lockedUntil && Date.parse(lockedUntil) > Date.now()) blockers.push('현재 연구 실행이 잠금 상태입니다. 중복 재개를 막기 위해 시작을 차단했습니다.');
  if (lockedUntil && Date.parse(lockedUntil) > Date.now()) {
    blockers.push(`예약된 대기 시간이 남아 있습니다: ${new Date(lockedUntil).toLocaleString('ko-KR')}`);
  }

  if (!apiKeyConfigured) blockers.push('서버에 GEMINI_API_KEY 환경변수가 설정되어 있지 않습니다.');
  if (!selectedModelConfigured) blockers.push(`선택한 Gemini 모델(${preferredModel})이 서버의 GEMINI_RESEARCH_MODELS 설정에 포함되어 있지 않습니다. 다른 모델을 직접 선택해 주세요.`);
  if (orderedModels.length === 0 && selectedModelConfigured) blockers.push('사용하도록 설정된 Gemini 모델이 없습니다.');
  if (models.length > 0 && models.every((item) => item.state === 'COOLDOWN')) {
    blockers.push('현재 대기 중이 아닌 Gemini 모델이 없습니다. 모델별 대기 종료 또는 Google 한도 복구를 확인해야 합니다.');
  }

  const dailyBlocked = models.filter((item) => item.dailyQuota);
  if (dailyBlocked.length) {
    warnings.push(`일일 무료 한도 초과 기록으로 제외된 모델: ${dailyBlocked.map((item) => item.model).join(', ')}`);
  }
  const timedOut = cooldowns.filter((item) => !item.dailyQuota);
  if (timedOut.length) {
    warnings.push(`일시 오류로 대기 중인 모델: ${timedOut.map((item) => item.model).join(', ')}`);
  }
  if (models.some((item) => item.state === 'AVAILABLE_TO_TRY')) {
    warnings.push('사용 가능 모델은 연구소 내부 대기 상태 기준입니다. Google 무료 한도의 실제 잔여량은 API 호출 전에는 확인할 수 없습니다.');
  }

  return {
    ready: blockers.length === 0,
    cycleId,
    runStatus,
    currentStep,
    requestCount,
    requestLimit,
    remainingCalls,
    preferredModel,
    apiKeyConfigured,
    models,
    blockers,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}
