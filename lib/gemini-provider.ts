import { clearGeminiModelCooldown, createGeminiRequestLog, finishGeminiRequestLog, getGeminiModelCooldowns, recordGeminiResearchRequest, setGeminiModelCooldown } from './gemini-usage';
import { getDatabase } from './db';

export const DEFAULT_GEMINI_RESEARCH_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

// The previous 70s reasoning / 25s Flash caps were shorter than observed healthy
// responses (Helium completed in ~47s). Allow headroom while staying below the
// 180s API route budget. Flash is faster but can still exceed 25s on busy runs.
const GEMINI_REASONING_TIMEOUT_MS = 155_000;
const GEMINI_FLASH_TIMEOUT_MS = 75_000;
const GEMINI_TRANSIENT_COOLDOWN_MS = 30_000;
const GEMINI_503_COOLDOWN_MS = 120_000;
const GEMINI_TIMEOUT_COOLDOWN_MS = 60_000;

export type GeminiRequestResult = {
  responseText: string;
  model: string;
};

type GeminiTextExtraction = {
  text: string;
  diagnostic: {
    candidateCount: number;
    promptBlockReason: string | null;
    candidates: Array<{
      finishReason: string | null;
      partCount: number;
      textPartCount: number;
      thoughtPartCount: number;
      partKeys: string[][];
    }>;
    usage: Record<string, unknown> | null;
  };
};

// Extract only final answer parts; internal thinking must not be mistaken for JSON output.
export function extractGeminiFinalText(responseText: string): GeminiTextExtraction {
  let envelope: unknown;
  try { envelope = JSON.parse(responseText); } catch {
    return { text: '', diagnostic: { candidateCount: 0, promptBlockReason: null, candidates: [], usage: null } };
  }
  const root = envelope && typeof envelope === 'object' ? envelope as Record<string, unknown> : {};
  const rawCandidates = Array.isArray(root.candidates) ? root.candidates : [];
  const candidates: GeminiTextExtraction['diagnostic']['candidates'] = [];
  const finalTexts: string[] = [];
  for (const rawCandidate of rawCandidates) {
    const candidate = rawCandidate && typeof rawCandidate === 'object' ? rawCandidate as Record<string, unknown> : {};
    const content = candidate.content && typeof candidate.content === 'object' ? candidate.content as Record<string, unknown> : {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    let textPartCount = 0;
    let thoughtPartCount = 0;
    const partKeys: string[][] = [];
    for (const rawPart of parts) {
      const part = rawPart && typeof rawPart === 'object' ? rawPart as Record<string, unknown> : {};
      partKeys.push(Object.keys(part).sort());
      if (part.thought === true) thoughtPartCount++;
      if (typeof part.text === 'string' && part.text.trim()) {
        textPartCount++;
        if (part.thought !== true) finalTexts.push(part.text);
      }
    }
    candidates.push({
      finishReason: typeof candidate.finishReason === 'string' ? candidate.finishReason : null,
      partCount: parts.length,
      textPartCount,
      thoughtPartCount,
      partKeys,
    });
  }
  const promptFeedback = root.promptFeedback && typeof root.promptFeedback === 'object' ? root.promptFeedback as Record<string, unknown> : {};
  const usage = root.usageMetadata && typeof root.usageMetadata === 'object' ? root.usageMetadata as Record<string, unknown> : null;
  return {
    text: finalTexts.join('').trim(),
    diagnostic: {
      candidateCount: rawCandidates.length,
      promptBlockReason: typeof promptFeedback.blockReason === 'string' ? promptFeedback.blockReason : null,
      candidates,
      usage,
    },
  };
}

function getDailyQuotaBlockedModel(errorMessage: string, errorAt: unknown): string | null {
  const isDailyQuota = /generate_content_free_tier_requests|requests?.{0,30}per.?day|daily.{0,30}(quota|limit)|quota.{0,30}resets?|limit.{0,30}per.?day/i.test(errorMessage);
  if (!isDailyQuota) return null;

  const modelMatch = errorMessage.match(/(?:model:\s*|HTTP\s*429[, ]+\(?)(gemini-[a-z0-9.-]+)/i);
  const model = modelMatch?.[1] ?? null;
  if (!model) return null;

  const retryMatch = errorMessage.match(/Please retry in\s*((?:\d+\s*h)?\s*(?:\d+\s*m)?\s*(?:[\d.]+\s*s)?)/i);
  if (!retryMatch?.[1]) {
    const timestamp = errorAt ? new Date(errorAt as string | number | Date).getTime() : NaN;
    return Number.isFinite(timestamp) && Date.now() < timestamp + 24 * 60 * 60_000 ? model : null;
  }
  const parts = retryMatch[1].match(/([\d.]+)\s*([hms])/gi) ?? [];
  const delayMs = parts.reduce((total, part) => {
    const match = part.match(/([\d.]+)\s*([hms])/i);
    if (!match) return total;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    return total + amount * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000);
  }, 0);
  const timestamp = errorAt ? new Date(errorAt as string | number | Date).getTime() : NaN;
  if (!Number.isFinite(timestamp) || delayMs <= 0) return model;
  return timestamp + delayMs + 5_000 > Date.now() ? model : null;
}

async function getModelOrder(cycleId: string): Promise<string[]> {
  const configured = process.env.GEMINI_RESEARCH_MODELS
    ?.split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const allowed = new Set<string>(DEFAULT_GEMINI_RESEARCH_MODELS);
  const models = [...(configured?.length ? configured : [...DEFAULT_GEMINI_RESEARCH_MODELS]), 'gemini-3.8-flash']
    .filter((model) => allowed.has(model));
  const uniqueModels = [...new Set(models)];
  // Try the preferred model first, then other configured models sequentially.
  // Never fan out or retry the same provider request in parallel.
  let orderedModels = [...uniqueModels];
  try {
    const sql = getDatabase();
    const rows = await sql`
      SELECT preferred_model
      FROM ai_research_model_preferences
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const preferred = String(rows[0]?.preferred_model ?? 'gemini-3.5-flash-lite');
    if (uniqueModels.includes(preferred)) {
      // Research uses exactly the manually selected model. A provider failure
      // must not silently spend quota on another model; the user can select a
      // different model and manually resume after checking AI Studio.
      orderedModels = [preferred];
    }
  } catch (error) {
    console.warn('[gemini-provider] Could not load cycle model preference; using default order.', error);
  }

  // Respect model-specific cooldowns before attempting sequential failover.
  try {
    const cooldowns = await getGeminiModelCooldowns(cycleId);
    const blocked = new Set(cooldowns.map((item) => item.model));
    orderedModels = orderedModels.filter((model) => !blocked.has(model));
    if (!orderedModels.length && cooldowns.length) {
      const next = cooldowns.find((item) => item.cooldownUntil);
      const when = next?.cooldownUntil ? new Date(next.cooldownUntil).toLocaleString('ko-KR') : 'Google 측 한도 복구 확인 후';
      throw new Error(`현재 사용 가능한 Gemini 모델이 없습니다. 모델별 대기 상태를 확인하세요. 다음 확인 시각: ${when}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('현재 사용 가능한 Gemini 모델')) throw error;
    console.warn('[gemini-provider] Could not inspect model cooldowns; continuing with configured order.', error);
  }

  // Compatibility check for older runs.
  try {
    const sql = getDatabase();
    const rows = await sql`
      SELECT COALESCE(provider_error, last_error, '') AS error_message, updated_at
      FROM ai_research_runs
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const blockedModel = getDailyQuotaBlockedModel(
      String(rows[0]?.error_message ?? ''),
      rows[0]?.updated_at,
    );
    if (blockedModel) {
      orderedModels = orderedModels.filter((model) => model !== blockedModel);
      if (!orderedModels.length) {
        throw new Error(`Gemini 모델 ${blockedModel}의 무료 일일 한도가 복구될 때까지 사용할 수 있는 대체 모델이 없습니다.`);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('무료 일일 한도')) throw error;
    console.warn('[gemini-provider] Could not inspect model-specific quota state; using configured order.', error);
  }

  return orderedModels;
}

function requestPayloadForModel(
  model: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const next = structuredClone(payload);
  const generationConfig = next.generationConfig;
  if (generationConfig && typeof generationConfig === 'object' && !Array.isArray(generationConfig)) {
    const config = { ...(generationConfig as Record<string, unknown>) };
    if (model !== 'gemini-3.8-flash') {
      // Gemini 4 / Helium ignore custom sampling values.
      delete config.temperature;
    }

    const thinkingConfig =
      config.thinkingConfig && typeof config.thinkingConfig === 'object'
        ? { ...(config.thinkingConfig as Record<string, unknown>) }
        : {};
    const requestedThinkingLevel = thinkingConfig.thinkingLevel;

    // Helium supports MINIMAL; Hydrogen and 3.8 Flash require LOW as their minimum.
    if (requestedThinkingLevel === 'MINIMAL' && model !== 'gemini-helium') {
      config.thinkingConfig = { thinkingLevel: 'LOW' };
    } else {
      config.thinkingConfig = Object.keys(thinkingConfig).length
        ? thinkingConfig
        : { thinkingLevel: 'LOW' };
    }
    next.generationConfig = config;
  }
  return next;
}

function shouldTryNextModel(status: number, message: string): boolean {
  return status === 403 || status === 404 || status === 429 ||
    status === 500 || status === 502 || status === 503 || status === 504 ||
    /timed?\s*out|AbortError|ECONNRESET|fetch failed/i.test(message);
}

function getRetryAfterMs(response: Response, detail: string): number {
  const retryMatch = detail.match(/Please retry in\s*((?:\d+\s*h)?\s*(?:\d+\s*m)?\s*(?:[\d.]+\s*s)?)/i);
  const parts = retryMatch?.[1]?.match(/([\d.]+)\s*([hms])/gi) ?? [];
  const parsed = parts.reduce((total, part) => {
    const match = part.match(/([\d.]+)\s*([hms])/i);
    if (!match) return total;
    const unit = match[2].toLowerCase();
    return total + Number(match[1]) * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000);
  }, 0);
  if (parsed > 0) return parsed;
  const header = response.headers.get('retry-after');
  if (!header) return 60_000;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(1_000, date - Date.now()) : 60_000;
}

export async function requestGeminiWithFallback(
  apiKey: string,
  payload: Record<string, unknown>,
  cycleId: string,
  timeoutMs = 120_000,
): Promise<GeminiRequestResult> {
  const models = await getModelOrder(cycleId);
  if (!models.length) throw new Error('사용 가능한 Gemini 연구 모델이 설정되지 않았습니다.');

  const errors: string[] = [];
  // Keep the entire sequential failover chain inside the Vercel route budget.
  // Each model gets the smaller of its normal timeout and the remaining chain budget.
  const chainDeadline = Date.now() + Math.min(timeoutMs + 45_000, 165_000);
  for (const model of models) {
    const remainingChainMs = chainDeadline - Date.now();
    if (remainingChainMs < 5_000) {
      errors.push('남은 서버 실행 시간이 부족하여 다음 Gemini 모델 호출을 생략했습니다.');
      break;
    }
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let requestLogId: number | null = null;
    let requestStartedAt = Date.now();
    let requestLogFinished = false;
    try {
      await recordGeminiResearchRequest(cycleId, model);
      requestStartedAt = Date.now();
      requestLogId = await createGeminiRequestLog(cycleId, model);
      // Start the timeout immediately before the provider network call, not during DB bookkeeping.
      // Give reasoning models more headroom while staying below the route's 180-second execution limit.
      const modelTimeoutMs = model === 'gemini-3.8-flash'
        ? GEMINI_FLASH_TIMEOUT_MS
        : GEMINI_REASONING_TIMEOUT_MS;
      const effectiveTimeoutMs = Math.min(timeoutMs, modelTimeoutMs, remainingChainMs - 2_000);
      timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      console.info('[gemini-provider] Request started', { cycleId, model, requestLogId, timeoutMs: effectiveTimeoutMs });
      const response = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(requestPayloadForModel(model, payload)),
          signal: controller.signal,
          cache: 'no-store',
        },
      );
      const responseText = await response.text();
      console.info('[gemini-provider] Response received', { cycleId, model, requestLogId, httpStatus: response.status, elapsedMs: Date.now() - requestStartedAt });
      if (response.ok) {
        let envelope: unknown;
        try {
          envelope = JSON.parse(responseText);
        } catch (parseError) {
          const detail = parseError instanceof Error ? parseError.message : 'invalid JSON';
          const message = 'Gemini API가 HTTP 200을 반환했지만 응답 본문이 올바른 JSON이 아닙니다. (' + model + '): ' + detail;
          await finishGeminiRequestLog(requestLogId, 'FAILED', requestStartedAt, {
            httpStatus: response.status,
            errorMessage: message,
          });
          requestLogFinished = true;
          errors.push(message);
          continue;
        }

        const extracted = extractGeminiFinalText(responseText);
        if (!extracted.text) {
          const message = 'Gemini API가 HTTP 200을 반환했지만 최종 텍스트 응답이 없습니다. (' +
            model + '): ' + JSON.stringify(extracted.diagnostic).slice(0, 900);
          console.warn('[gemini-provider] HTTP 200 without final text', {
            cycleId, model, requestLogId, diagnostic: extracted.diagnostic,
          });
          await finishGeminiRequestLog(requestLogId, 'FAILED', requestStartedAt, {
            httpStatus: response.status,
            errorMessage: message,
          });
          requestLogFinished = true;
          const maxTokens = extracted.diagnostic.candidates.some((candidate) => candidate.finishReason === 'MAX_TOKENS');
          await setGeminiModelCooldown(
            cycleId,
            model,
            maxTokens ? '추론 토큰 소진으로 최종 응답 미생성' : '최종 텍스트 응답 미생성',
            10 * 60_000,
          );
          errors.push(message);
          continue;
        }

        await finishGeminiRequestLog(requestLogId, 'SUCCESS', requestStartedAt, { httpStatus: response.status });
        requestLogFinished = true;
        await clearGeminiModelCooldown(cycleId, model);
        return { responseText, model };
      }

      let detail = responseText.slice(0, 1200);
      try {
        const parsed = JSON.parse(responseText);
        detail = parsed?.error?.message ?? parsed?.message ?? detail;
      } catch {
        // Keep provider response text.
      }
      const message = 'Gemini API 오류 (HTTP ' + response.status + ', ' + model + '): ' + detail;
      if (response.status === 429) {
        const daily = /free.?tier|generate_content_free_tier_requests|per.?day|daily|requests?.{0,30}per.?day/i.test(detail);
        await setGeminiModelCooldown(cycleId, model, daily ? 'Google 무료 일일 한도 초과' : 'Google 요청 속도 제한', daily ? null : getRetryAfterMs(response, detail), daily);
      } else if (response.status === 503) {
        await setGeminiModelCooldown(cycleId, model, 'Gemini 서버 일시 장애(HTTP 503)', GEMINI_503_COOLDOWN_MS);
      } else if (response.status === 502 || response.status === 504) {
        await setGeminiModelCooldown(cycleId, model, `Gemini 서버 일시 장애(HTTP ${response.status})`, GEMINI_TRANSIENT_COOLDOWN_MS);
      }
      await finishGeminiRequestLog(requestLogId, 'FAILED', requestStartedAt, {
        httpStatus: response.status,
        errorMessage: message,
      });
      requestLogFinished = true;
      errors.push(message);
      if (!shouldTryNextModel(response.status, detail)) throw new Error(message);
    } catch (error) {
      const rawMessage = error instanceof Error
        ? (error.name === 'AbortError' ? 'Gemini 응답 시간이 초과되었습니다.' : error.message)
        : 'Gemini 요청 실패';
      const message = rawMessage.includes(model) ? rawMessage : rawMessage + ' (' + model + ')';
      if (!requestLogFinished) {
        if (error instanceof Error && (error.name === 'AbortError' || /timed? out|fetch failed|ECONNRESET/i.test(error.message))) {
          await setGeminiModelCooldown(
            cycleId,
            model,
            error instanceof Error && error.name === 'AbortError'
              ? `앱 응답 대기시간 초과(${Math.round((model === 'gemini-3.8-flash' ? GEMINI_FLASH_TIMEOUT_MS : GEMINI_REASONING_TIMEOUT_MS) / 1000)}초)`
              : 'Gemini 네트워크 오류',
            model === 'gemini-3.5-flash-lite'
              ? GEMINI_TRANSIENT_COOLDOWN_MS
              : error instanceof Error && error.name === 'AbortError'
                ? GEMINI_TIMEOUT_COOLDOWN_MS
                : GEMINI_TRANSIENT_COOLDOWN_MS,
          );
        }
        const status = error instanceof Error
          ? Number(error.message.match(/HTTP (\d+)/)?.[1] ?? 0) || null
          : null;
        await finishGeminiRequestLog(requestLogId, 'FAILED', requestStartedAt, {
          httpStatus: status,
          errorMessage: message,
        });
        requestLogFinished = true;
      }
      if (error instanceof Error && error.message.startsWith('Gemini API 오류')) {
        const status = Number(error.message.match(/HTTP (\d+)/)?.[1] ?? 0);
        if (!shouldTryNextModel(status, error.message)) throw error;
      }
      if (!errors.includes(message)) errors.push(message);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  throw new Error(
    errors.length
      ? `모든 Gemini 연구 모델 호출에 실패했습니다.\n${errors.join('\n')}`
      : '사용 가능한 Gemini 연구 모델 호출에 실패했습니다.',
  );
}
