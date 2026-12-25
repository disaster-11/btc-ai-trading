import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_GEMINI_ATTEMPTS_PER_RUN = 20;
const LEGACY_GEMINI_ATTEMPT_LIMIT = 10;
// Use one provider request per invocation. Resume is the retry boundary,
// which prevents an exhausted run budget from masking the original timeout.
const GEMINI_MAX_ATTEMPTS = 1;
const GEMINI_ATTEMPT_TIMEOUT_MS = 40_000;

type CandidateRecord = {
  candidate_id: string | number;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown> | null;
  entry_rules: Record<string, unknown> | null;
  exit_rules: Record<string, unknown> | null;
  candidate_status: string;
  candidate_rejection_reason: string | null;
  evaluation_stage: string | null;
  dataset_role: string | null;
  total_return_pct: number | string | null;
  max_drawdown_pct: number | string | null;
  win_rate: number | string | null;
  profit_factor: number | string | null;
  total_trades: number | string | null;
  total_fees: number | string | null;
  slippage_cost: number | string | null;
  passed: boolean | null;
  rejection_reason: string | null;
};

function jsonResponse(data: Record<string, unknown>, status = 200) {
  return NextResponse.json(data, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveId(value: unknown): string | null {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
  ) return String(value);

  if (
    typeof value === 'string' &&
    /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value))
  ) return value;

  return null;
}

function extractJson(value: string): string | null {
  const cleaned = value.replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    JSON.parse(cleaned);
    return cleaned;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const candidate = cleaned.slice(start, end + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      return null;
    }
  }
}


function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return [408, 429, 500, 502, 503, 504].includes(status);
}

function parseProviderRetryAt(detail: string, retryAfterHeader: string | null): Date {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    const dateValue = Date.parse(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds > 0) return new Date(Date.now() + seconds * 1000);
    if (Number.isFinite(dateValue) && dateValue > Date.now()) return new Date(dateValue);
  }

  const match = detail.match(/retry in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (match) {
    const ms = (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
    if (ms > 0) return new Date(Date.now() + ms);
  }
  // If Google omits a reset hint, pause for one hour rather than repeatedly burning requests.
  return new Date(Date.now() + 60 * 60 * 1000);
}


async function requestGeminiWithRetry(
  apiKey: string,
  prompt: string,
  sql: ReturnType<typeof getDatabase>,
  cycleId: string,
): Promise<{ responseText: string; geminiAttempts: number }> {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${GEMINI_MODEL}:generateContent`;
  let lastError = '알 수 없는 Gemini 오류';
  let lastReservedAttempt = 0;

  for (let attempt = 1; attempt <= GEMINI_MAX_ATTEMPTS; attempt++) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = 2000;
    let allowRetry = true;

    // Reserve quota atomically before every provider request, including retries.
    const reserved = await sql`
      UPDATE ai_research_runs
      SET research_config = jsonb_set(
        COALESCE(research_config, '{}'::jsonb),
        '{autonomousResearch}',
        COALESCE(research_config->'autonomousResearch', '{}'::jsonb)
        || jsonb_build_object(
          'geminiAttempts',
          COALESCE((research_config #>> '{autonomousResearch,geminiAttempts}')::int, 0) + 1
        ),
        TRUE
      ),
      updated_at = NOW()
      WHERE cycle_id = ${cycleId}
        AND COALESCE((research_config #>> '{autonomousResearch,geminiAttempts}')::int, 0) < ${MAX_GEMINI_ATTEMPTS_PER_RUN}
      RETURNING research_config
    `;

    if (reserved.length === 0) {
      throw new Error(lastError === '알 수 없는 Gemini 오류'
        ? `이번 연구의 Gemini 요청 한도(${MAX_GEMINI_ATTEMPTS_PER_RUN}회)를 모두 사용했습니다. 추가 요청은 보내지 않았습니다.`
        : lastError);
    }

    const reservedConfig = isRecord(reserved[0].research_config)
      ? reserved[0].research_config
      : {};
    const reservedAutonomous = isRecord(reservedConfig.autonomousResearch)
      ? reservedConfig.autonomousResearch
      : {};
    lastReservedAttempt = Number(reservedAutonomous.geminiAttempts ?? 0);

    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), GEMINI_ATTEMPT_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: prompt }] },
          contents: [{
            role: 'user',
            parts: [{ text: '모든 후보를 비교 분석하고 다음 세대 연구 방향을 JSON으로 작성해라.' }],
          }],
          generationConfig: {
            responseMimeType: 'application/json',
            maxOutputTokens: 6000,
            thinkingConfig: { thinkingLevel: 'LOW' },
          },
        }),
        signal: controller.signal,
        cache: 'no-store',
      });

      const responseText = await response.text();
      if (response.ok) {
        return { responseText, geminiAttempts: lastReservedAttempt };
      }

      let detail = responseText.slice(0, 800);
      try {
        const parsed = JSON.parse(responseText);
        detail = parsed?.error?.message ?? detail;
      } catch {}

      lastError = `Gemini API 오류 (HTTP ${response.status}): ${detail}`;
      const retryAfter = response.headers.get('retry-after');

      const isDailyQuotaExceeded =
        response.status === 429 &&
        /quota exceeded|requests per day limit exceeded|free_tier_requests/i.test(detail);
      if (isDailyQuotaExceeded) {
        const retryAt = parseProviderRetryAt(detail, retryAfter);
        // A provider quota rejection is not a usable research attempt. Refund the
        // reservation and persist a cooldown so resume cannot call Gemini early.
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
              ${retryAt.toISOString()}::text
            ),
            TRUE
          ),
          updated_at = NOW()
          WHERE cycle_id = ${cycleId}
        `;
        allowRetry = false;
        lastError += ` Gemini 무료 등급 한도 초과로 ${retryAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} 이후 재개할 수 있습니다. 내부 연구 요청 횟수는 복구했습니다.`;
        throw new Error(lastError);
      }
      // Provider overload (503) is transient, not a consumed research attempt.
      // Refund the reservation and persist a short cooldown so resume does not
      // immediately spend another internal attempt against an overloaded provider.
      if (response.status === 503) {
        const retryAt = retryAfter
          ? parseProviderRetryAt(detail, retryAfter)
          : new Date(Date.now() + 5 * 60 * 1000);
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
              ${retryAt.toISOString()}::text
            ),
            TRUE
          ),
          updated_at = NOW()
          WHERE cycle_id = ${cycleId}
        `;
        allowRetry = false;
        throw new Error(
          `Gemini 제공자 일시 과부하(HTTP 503)입니다. 내부 연구 요청 횟수는 복구했으며 ${retryAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} 이후 재개해 주세요. 추가 요청은 보내지 않았습니다.`,
        );
      }

      if (retryAfter) {
        const seconds = Number(retryAfter);
        const dateDelay = Date.parse(retryAfter) - Date.now();
        const requestedDelay = Number.isFinite(seconds) ? seconds * 1000 : dateDelay;
        if (Number.isFinite(requestedDelay) && requestedDelay > 0) {
          if (requestedDelay > 5000) {
            allowRetry = false;
            lastError += ' 재시도 대기 시간이 길어 이번 실행에서는 재시도하지 않습니다.';
          } else {
            retryDelayMs = Math.max(1000, requestedDelay);
          }
        }
      }

      if (!isRetryableStatus(response.status) || attempt === GEMINI_MAX_ATTEMPTS || !allowRetry) {
        throw new Error(lastError);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Gemini API 오류')) {
        lastError = error.message;
        const match = error.message.match(/HTTP (\d+)/);
        const status = match ? Number(match[1]) : 0;
        if (!isRetryableStatus(status) || attempt === GEMINI_MAX_ATTEMPTS || !allowRetry) {
          throw error;
        }
      } else {
        lastError = error instanceof Error
          ? error.name === 'AbortError'
            ? 'Gemini 분석 응답 시간이 초과되었습니다.'
            : error.message
          : 'Gemini 분석 네트워크 요청에 실패했습니다.';
        if (attempt === GEMINI_MAX_ATTEMPTS) throw new Error(lastError);
      }
    } finally {
      if (typeof timeout !== 'undefined') clearTimeout(timeout);
    }

    await sleep(retryDelayMs);
  }

  throw new Error(lastError);
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildPrompt(
  cycle: { instrument: string; timeframe: string },
  generation: number,
  candidates: CandidateRecord[],
): string {
  const grouped = new Map<string, Record<string, unknown>>();

  for (const row of candidates) {
    const id = String(row.candidate_id);
    if (!grouped.has(id)) {
      grouped.set(id, {
        candidateId: id,
        name: row.strategy_name,
        strategyType: row.strategy_type,
        hypothesis: row.hypothesis,
        parameters: row.parameters ?? {},
        entryRules: row.entry_rules ?? {},
        exitRules: row.exit_rules ?? {},
        candidateStatus: row.candidate_status,
        candidateRejectionReason: row.candidate_rejection_reason,
        evaluations: [],
      });
    }

    if (row.evaluation_stage && row.dataset_role) {
      const item = grouped.get(id)!;
      const evaluations = item.evaluations as Array<Record<string, unknown>>;
      evaluations.push({
        stage: row.evaluation_stage,
        datasetRole: row.dataset_role,
        totalReturnPct: numberOrNull(row.total_return_pct),
        maxDrawdownPct: numberOrNull(row.max_drawdown_pct),
        winRate: numberOrNull(row.win_rate),
        profitFactor: numberOrNull(row.profit_factor),
        totalTrades: numberOrNull(row.total_trades),
        totalFees: numberOrNull(row.total_fees),
        slippageCost: numberOrNull(row.slippage_cost),
        passed: row.passed,
        rejectionReason: row.rejection_reason,
      });
    }
  }

  return `
너는 BTC-USDT 전략 연구팀의 독립적인 퀀트 연구 분석가다.
이번 입력은 ${cycle.instrument} ${cycle.timeframe}의 ${generation}세대 후보 전체다.

반드시 지킬 규칙:
1. 입력된 모든 후보를 빠짐없이 비교한다. 탈락 후보도 분석한다.
2. TRAIN 결과는 학습 구간의 성과이고 VALIDATION은 일반화 여부를 확인하는 구간이다.
3. VALIDATION 수치에 맞춰 규칙을 미세 조정하라고 지시하지 않는다. VALIDATION은 과적합 징후와 일반화 실패의 진단 자료로만 사용한다.
4. TEST 데이터와 TEST 결과는 제공되지 않았다. TEST에 관해 추측하거나 결과를 만들어내지 않는다.
5. 작은 표본에서 인과관계를 단정하지 않는다. PF·수익률·거래 수·낙폭을 함께 고려한다.
6. TRAIN/VALIDATION에 결과가 없는 항목은 임의로 추정하지 않는다.
7. 다음 세대는 실패한 후보의 아이디어도 변형해 실험할 수 있다. 부모 후보는 통과 여부만으로 제한하지 않는다.
8. 지나친 조건 추가, 파라미터 미세조정, 사실상 동일한 후보 복제를 피하고 실험 간 차이를 명확히 한다.
9. 기존 평가 기준을 변경하거나 통과를 선언하지 않는다. 평가는 별도 백테스트 엔진만 수행한다.
10. 아래 JSON 스키마에 맞는 JSON 객체만 반환한다. 마크다운을 쓰지 않는다.

응답 스키마:
{
  "schemaVersion": 1,
  "generation": ${generation},
  "cohortSummary": "세대 전체의 핵심 비교 요약",
  "candidateDiagnoses": [
    {
      "candidateId": "후보 ID",
      "diagnosis": "개별 진단",
      "strengths": ["근거가 있는 강점"],
      "weaknesses": ["근거가 있는 약점"],
      "generalizationAssessment": "TRAIN과 VALIDATION 차이에 대한 평가",
      "experimentIdeas": ["후속 실험 아이디어"]
    }
  ],
  "commonFailurePatterns": ["공통 실패 원인과 근거"],
  "promisingMechanisms": ["상대적으로 유망한 원리와 한계"],
  "nextGeneration": {
    "decision": "CONTINUE 또는 STOP",
    "decisionReason": "계속 또는 중단하는 이유",
    "hypotheses": [
      {
        "hypothesis": "검증 가능한 다음 가설",
        "parentCandidateIds": ["기반 후보 ID"],
        "plannedChange": "바꿀 핵심 요소 하나 또는 소수",
        "expectedEffect": "기대하는 효과",
        "risk": "실패 가능성 또는 부작용"
      }
    ],
    "diversityPlan": "후보 간 실험 차이를 확보하는 계획"
  },
  "uncertaintyNotes": ["표본 부족, 데이터 한계, 해석상 주의점"]
}

${JSON.stringify(Array.from(grouped.values()))}
`;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return jsonResponse({ success: false, error: 'Gemini API 키가 등록되지 않았습니다.' }, 500);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ success: false, error: '요청 JSON이 올바르지 않습니다.' }, 400);
    }

    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'cycleId')) {
      return jsonResponse({ success: false, error: '요청 데이터 구조가 올바르지 않습니다.' }, 400);
    }

    const cycleId = parsePositiveId(body.cycleId);
    if (!cycleId) {
      return jsonResponse({ success: false, error: '올바른 cycleId가 필요합니다.' }, 400);
    }

    const sql = getDatabase();
    const [cycleRows, runRows] = await Promise.all([
      sql`
        SELECT id, instrument, timeframe, status
        FROM ai_research_cycles
        WHERE id = ${cycleId}
        LIMIT 1
      `,
      sql`
        SELECT current_generation, max_generations, current_step, status, research_config, last_error, updated_at
        FROM ai_research_runs
        WHERE cycle_id = ${cycleId}
        LIMIT 1
      `,
    ]);

    if (cycleRows.length === 0 || runRows.length === 0) {
      return jsonResponse({ success: false, error: '연구 사이클 또는 실행 정보를 찾을 수 없습니다.' }, 404);
    }

    const cycle = cycleRows[0] as { instrument: string; timeframe: string };
    const run = runRows[0] as {
      current_generation: number;
      max_generations: number;
      current_step: string;
      status: string;
      research_config: Record<string, unknown> | null;
      last_error: string | null;
      updated_at: Date | string;
    };
    const generation = Number(run.current_generation);

    if (
      cycle.instrument !== 'BTC-USDT' ||
      !['1H', '4H', '1D'].includes(cycle.timeframe) ||
      !Number.isInteger(generation) ||
      generation < 1 ||
      generation > 5
    ) {
      return jsonResponse({ success: false, error: '연구 설정 또는 세대 정보가 올바르지 않습니다.' }, 409);
    }

    if (run.status !== 'RUNNING' || run.current_step !== 'ANALYZE') {
      return jsonResponse({ success: false, error: '연구 오케스트레이터가 AI 분석 단계를 요청하지 않았습니다.' }, 409);
    }

    const config = isRecord(run.research_config) ? run.research_config : {};
    const autonomous = isRecord(config.autonomousResearch) ? config.autonomousResearch : {};

    // One-time recovery for legacy quota failures that consumed the final slot.
    const legacyError = run.last_error;
    const priorAnalyses = isRecord(autonomous.analyses) ? autonomous.analyses : {};
    const hasNoPriorAnalysis = Object.keys(priorAnalyses).length === 0;
    const attemptsExhausted = Number(autonomous.geminiAttempts ?? 0) >= LEGACY_GEMINI_ATTEMPT_LIMIT;
    const legacyQuotaError = typeof legacyError === 'string' &&
      /HTTP 429/i.test(legacyError) &&
      /quota exceeded|requests per day limit exceeded|free_tier_requests/i.test(legacyError);
    // Older orchestration could mask Google's detailed 429 with the generic cap message.
    const legacyMaskedQuotaError = typeof legacyError === 'string' &&
      /Gemini 요청 한도\s*\(\s*10회\s*\)/i.test(legacyError) &&
      attemptsExhausted && hasNoPriorAnalysis;
    if ((legacyQuotaError || legacyMaskedQuotaError) &&
        autonomous.quotaRecoveryApplied !== true &&
        typeof autonomous.providerRetryAfterAt !== 'string') {
      const retryAtMatch = typeof legacyError === 'string'
        ? legacyError.match(/retry in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i)
        : null;
      const delayMs = retryAtMatch
        ? (Number(retryAtMatch[1] ?? 0) * 3600 + Number(retryAtMatch[2] ?? 0) * 60 + Number(retryAtMatch[3] ?? 0)) * 1000
        : legacyMaskedQuotaError
          ? 4 * 60 * 60 * 1000
          : 60 * 60 * 1000;
      const errorTime = new Date(run.updated_at).getTime();
      const legacyRetryAt = new Date((Number.isFinite(errorTime) ? errorTime : Date.now()) + delayMs);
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
            ${legacyRetryAt.toISOString()}::text,
            'quotaRecoveryApplied',
            TRUE
          ),
          TRUE
        ),
        updated_at = NOW()
        WHERE cycle_id = ${cycleId}
      `;
      if (legacyRetryAt.getTime() > Date.now()) {
        return jsonResponse({
          success: false,
          error: `기존 Gemini 무료 등급 한도 초과 기록을 복구했습니다. ${legacyRetryAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} 이후 재개해 주세요. 추가 요청은 보내지 않았습니다.`,
          retryAfterAt: legacyRetryAt.toISOString(),
          resumable: true,
        }, 429);
      }
    }
    const analyses = isRecord(autonomous.analyses) ? autonomous.analyses : {};

    const providerRetryAfterAt = typeof autonomous.providerRetryAfterAt === 'string'
      ? Date.parse(autonomous.providerRetryAfterAt)
      : NaN;
    if (Number.isFinite(providerRetryAfterAt) && providerRetryAfterAt > Date.now()) {
      return jsonResponse({
        success: false,
        error: `Gemini 제공자 한도 대기 중입니다. ${new Date(providerRetryAfterAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} 이후 기존 연구를 재개해 주세요. 추가 요청은 보내지 않았습니다.`,
        retryAfterAt: new Date(providerRetryAfterAt).toISOString(),
        resumable: true,
      }, 429);
    }
    const existingAnalysis = analyses[String(generation)];

    if (isRecord(existingAnalysis)) {
      return jsonResponse({
        success: true,
        reusedExistingAnalysis: true,
        generation,
        analysis: existingAnalysis,
      });
    }

    const candidateRows = await sql`
      SELECT
        c.id AS candidate_id,
        c.strategy_name,
        c.strategy_type,
        c.hypothesis,
        c.parameters,
        c.entry_rules,
        c.exit_rules,
        c.status AS candidate_status,
        c.rejection_reason AS candidate_rejection_reason,
        e.evaluation_stage,
        e.dataset_role,
        e.total_return_pct,
        e.max_drawdown_pct,
        e.win_rate,
        e.profit_factor,
        e.total_trades,
        e.total_fees,
        e.slippage_cost,
        e.passed,
        e.rejection_reason
      FROM ai_strategy_candidates c
      LEFT JOIN ai_strategy_evaluations e
        ON e.candidate_id = c.id
        AND e.dataset_role IN ('TRAIN', 'VALIDATION')
        AND e.evaluation_stage IN ('TRAINING', 'VALIDATION')
      WHERE c.cycle_id = ${cycleId}
        AND c.generation = ${generation}
        AND c.status IN ('PASSED', 'REJECTED')
      ORDER BY c.id ASC, e.dataset_role ASC
    ` as CandidateRecord[];

    if (candidateRows.length === 0) {
      return jsonResponse({ success: false, error: '분석할 평가 완료 후보가 없습니다.' }, 422);
    }

    const incompleteRows = await sql`
      SELECT COUNT(*)::int AS count
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND generation = ${generation}
        AND status = 'GENERATED'
    `;
    if (Number(incompleteRows[0]?.count ?? 0) > 0) {
      return jsonResponse({ success: false, error: '현재 세대의 후보 평가가 아직 끝나지 않았습니다.' }, 409);
    }

    const { responseText, geminiAttempts } = await requestGeminiWithRetry(
      apiKey,
      buildPrompt(cycle, generation, candidateRows),
      sql,
      cycleId,
    );

    let geminiData: {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    try {
      geminiData = JSON.parse(responseText);
    } catch {
      throw new Error('Gemini 응답을 JSON으로 해석할 수 없습니다.');
    }

    const generatedText = geminiData.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? '')
      .join('')
      .trim() ?? '';
    const jsonText = extractJson(generatedText);
    if (!jsonText) throw new Error('AI 분석 결과가 올바른 JSON 형식이 아닙니다.');

    const analysis = JSON.parse(jsonText) as Record<string, unknown>;
    if (
      analysis.schemaVersion !== 1 ||
      analysis.generation !== generation ||
      !Array.isArray(analysis.candidateDiagnoses) ||
      !Array.isArray(analysis.commonFailurePatterns) ||
      !isRecord(analysis.nextGeneration) ||
      !['CONTINUE', 'STOP'].includes(String(analysis.nextGeneration.decision))
    ) {
      throw new Error('AI 분석 결과가 필수 스키마를 충족하지 않습니다.');
    }

    const diagnosisIds = new Set(
      (analysis.candidateDiagnoses as Array<Record<string, unknown>>)
        .map((item) => String(item.candidateId)),
    );
    const expectedIds = new Set(
      Array.from(new Set(candidateRows.map((row) => String(row.candidate_id)))),
    );
    if (diagnosisIds.size !== expectedIds.size || [...expectedIds].some((id) => !diagnosisIds.has(id))) {
      throw new Error('AI 분석 결과에서 후보 일부가 누락되거나 중복되었습니다.');
    }

    await sql`
      UPDATE ai_research_runs
      SET
        research_config = jsonb_set(
          COALESCE(research_config, '{}'::jsonb),
          '{autonomousResearch,analyses}',
          COALESCE(research_config #> '{autonomousResearch,analyses}', '{}'::jsonb)
          || jsonb_build_object(${String(generation)}, ${JSON.stringify(analysis)}::jsonb),
          TRUE
        ),
        current_step = 'GENERATE',
        last_error = NULL,
        last_heartbeat_at = NOW(),
        updated_at = NOW()
      WHERE cycle_id = ${cycleId}
    `;

    return jsonResponse({
      success: true,
      generation,
      geminiAttempts,
      candidateCount: expectedIds.size,
      analysis,
    });
  } catch (error) {
    console.error('AI research analysis error:', error);
    return jsonResponse({
      success: false,
      error: error instanceof Error ? error.message : 'AI 분석 단계에서 오류가 발생했습니다.',
      resumable: true,
    }, 500);
  }
}
