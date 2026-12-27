import { createGeminiRequestLog, finishGeminiRequestLog, recordGeminiResearchRequest } from './gemini-usage';
import { getDatabase } from './db';

export const DEFAULT_GEMINI_RESEARCH_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
] as const;

export type GeminiRequestResult = {
  responseText: string;
  model: string;
};

async function getModelOrder(cycleId: string): Promise<string[]> {
  const configured = process.env.GEMINI_RESEARCH_MODELS
    ?.split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const allowed = new Set<string>(DEFAULT_GEMINI_RESEARCH_MODELS);
  const models = (configured?.length ? configured : [...DEFAULT_GEMINI_RESEARCH_MODELS])
    .filter((model) => allowed.has(model));
  const uniqueModels = [...new Set(models)];
  try {
    const sql = getDatabase();
    const rows = await sql`
      SELECT preferred_model
      FROM ai_research_model_preferences
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const preferred = String(rows[0]?.preferred_model ?? '');
    if (uniqueModels.includes(preferred)) {
      return [preferred, ...uniqueModels.filter((model) => model !== preferred)];
    }
  } catch (error) {
    console.warn('[gemini-provider] Could not load cycle model preference; using default order.', error);
  }
  return uniqueModels;
}

function requestPayloadForModel(
  model: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const next = structuredClone(payload);
  if (model !== 'gemini-3.8-flash') {
    const generationConfig = next.generationConfig;
    if (generationConfig && typeof generationConfig === 'object' && !Array.isArray(generationConfig)) {
      const config = { ...(generationConfig as Record<string, unknown>) };
      // Gemini 4 / Helium ignore custom sampling values; reasoning depth is controlled by thinkingLevel.
      delete config.temperature;
      config.thinkingConfig = { thinkingLevel: 'HIGH' };
      next.generationConfig = config;
    }
  }
  return next;
}

function shouldTryNextModel(status: number, message: string): boolean {
  return status === 403 || status === 404 || status === 429 ||
    status === 500 || status === 502 || status === 503 || status === 504 ||
    /timed?\s*out|AbortError|ECONNRESET|fetch failed/i.test(message);
}

export async function requestGeminiWithFallback(
  apiKey: string,
  payload: Record<string, unknown>,
  cycleId: string,
  timeoutMs = 70_000,
): Promise<GeminiRequestResult> {
  const models = await getModelOrder(cycleId);
  if (!models.length) throw new Error('사용 가능한 Gemini 연구 모델이 설정되지 않았습니다.');

  const errors: string[] = [];
  for (const model of models) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let requestLogId: number | null = null;
    let requestStartedAt = Date.now();
    let requestLogFinished = false;
    try {
      await recordGeminiResearchRequest(cycleId, model);
      requestStartedAt = Date.now();
      requestLogId = await createGeminiRequestLog(cycleId, model);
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
      if (response.ok) {
        await finishGeminiRequestLog(requestLogId, 'SUCCESS', requestStartedAt, { httpStatus: response.status });
        requestLogFinished = true;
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
      await finishGeminiRequestLog(requestLogId, 'FAILED', requestStartedAt, {
        httpStatus: response.status,
        errorMessage: message,
      });
      requestLogFinished = true;
      errors.push(message);
      if (!shouldTryNextModel(response.status, detail)) throw new Error(message);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('이번 연구의 Gemini 안전 호출 상한')) throw error;
      const message = error instanceof Error
        ? (error.name === 'AbortError' ? 'Gemini 응답 시간이 초과되었습니다. (' + model + ')' : error.message)
        : 'Gemini 요청 실패 (' + model + ')';
      if (!requestLogFinished) {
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
      clearTimeout(timeout);
    }
  }

  throw new Error(
    errors.length
      ? `모든 Gemini 연구 모델 호출에 실패했습니다.\n${errors.join('\n')}`
      : '사용 가능한 Gemini 연구 모델 호출에 실패했습니다.',
  );
}
