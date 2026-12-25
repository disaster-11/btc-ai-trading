
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  STRATEGY_SPEC_VERSION,
  validateStrategySpec,
  type StrategySpec,
} from '../../../../lib/strategy-spec';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_CANDIDATES = 3;
const MAX_GENERATION = 5;
// One provider request per invocation; a user-approved resume is the retry boundary.
const GEMINI_MAX_ATTEMPTS = 1;
// Leave headroom below the 60s Vercel function ceiling for parsing and persistence.
const GEMINI_ATTEMPT_TIMEOUT_MS = 40_000;
const MAX_GEMINI_ATTEMPTS_PER_RUN = 20;

type ResearchCycle = {
  id: string;
  cycle_name: string;
  instrument: string;
  timeframe: string;
  status: string;
  research_config: Record<string, unknown>;
  total_candidates: number;
};

type ParentCandidate = {
  id: string;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
  train_metrics: Record<string, unknown>;
  validation_metrics: Record<string, unknown>;
  candidate_status: string;
  rejection_reason: string | null;
};

type GeneratedItem = {
  parentIndex?: unknown;
  strategy?: unknown;
};

function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(data, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractJson(text: string): string | null {
  const cleaned = text
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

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

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (isRecord(value)) {
    const keys = Object.keys(value).sort();

    return `{${keys.map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

function strategyFingerprint(strategy: StrategySpec): string {
  return stableStringify({
    direction: strategy.direction,
    strategyType: strategy.strategyType,
    entry: strategy.entry,
    exit: strategy.exit,
    risk: strategy.risk,
  });
}

function isRetryableStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

async function requestGeminiWithRetry(
  apiKey: string,
  requestPayload: Record<string, unknown>,
  sql: ReturnType<typeof getDatabase>,
  cycleId: string,
): Promise<string> {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${GEMINI_MODEL}:generateContent`;

  let lastError = '알 수 없는 Gemini 오류';

  for (let attempt = 1; attempt <= GEMINI_MAX_ATTEMPTS; attempt++) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = 2000;
    let allowRetry = true;

    try {
      console.log(
        `Gemini request attempt ${attempt}/${GEMINI_MAX_ATTEMPTS}`,
      );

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
        RETURNING id
      `;

      if (reserved.length === 0) {
        throw new Error(`이번 연구의 Gemini 요청 한도(${MAX_GEMINI_ATTEMPTS_PER_RUN}회)를 모두 사용했습니다. 추가 요청은 보내지 않았습니다.`);
      }

      const controller = new AbortController();
      timeout = setTimeout(
        () => controller.abort(),
        GEMINI_ATTEMPT_TIMEOUT_MS,
      );

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(requestPayload),
        signal: controller.signal,
        cache: 'no-store',
      });

      const responseText = await response.text();

      if (!response.ok) {
        let detail = responseText.slice(0, 1000);

        try {
          const parsed = JSON.parse(responseText);
          detail =
            parsed?.error?.message ??
            parsed?.message ??
            detail;
        } catch {
          // Keep the original response text.
        }

        lastError =
          `Gemini API 오류 (HTTP ${response.status}): ${detail}`;

        console.error(
          `Gemini API error on attempt ${attempt}:`,
          response.status,
          detail,
        );

        // Respect Retry-After when it is short enough for this invocation.
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter) {
          const seconds = Number(retryAfter);
          const dateDelay = Date.parse(retryAfter) - Date.now();
          const requestedDelay = Number.isFinite(seconds)
            ? seconds * 1000
            : dateDelay;

          if (Number.isFinite(requestedDelay) && requestedDelay > 0) {
            if (requestedDelay > 5000) {
              allowRetry = false;
              lastError += ' 재시도 대기 시간이 길어 이번 실행에서는 재시도하지 않습니다.';
            } else {
              retryDelayMs = Math.max(1000, requestedDelay);
            }
          }
        }

        if (
          !isRetryableStatus(response.status) ||
          attempt === GEMINI_MAX_ATTEMPTS ||
          !allowRetry
        ) {
          throw new Error(lastError);
        }
      } else {
        return responseText;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('Gemini API 오류')
      ) {
        lastError = error.message;

        const statusMatch = error.message.match(/HTTP (\d+)/);
        const status = statusMatch ? Number(statusMatch[1]) : 0;

        if (
          !isRetryableStatus(status) ||
          attempt === GEMINI_MAX_ATTEMPTS ||
          !allowRetry
        ) {
          throw error;
        }
      } else {
        lastError =
          error instanceof Error
            ? error.name === 'AbortError'
              ? 'Gemini 응답 시간이 초과되었습니다.'
              : error.message
            : 'Gemini 네트워크 요청에 실패했습니다.';

        console.error(
          `Gemini network error on attempt ${attempt}:`,
          lastError,
        );

        if (attempt === GEMINI_MAX_ATTEMPTS) {
          throw new Error(lastError);
        }
      }
    } finally {
      if (typeof timeout !== 'undefined') clearTimeout(timeout);
    }

    console.log(
      `Gemini retry scheduled after ${retryDelayMs}ms`,
    );

    await sleep(retryDelayMs);
  }

  throw new Error(lastError);
}

function buildSystemInstruction(
  timeframe: string,
  candidateCount: number,
  generation: number,
  parents: ParentCandidate[],
  analysis: Record<string, unknown> | null,
): string {
  const baseRules = `
너는 BTC-USDT 자동매매 전략을 연구하는 퀀트 전략 연구 AI다.

반드시 다음 규칙을 지켜라.

1. 출력은 JSON 객체 하나만 반환한다.
2. 마크다운이나 코드 블록을 JSON 바깥에 추가하지 않는다.
3. 전략은 정확히 ${candidateCount}개 생성한다.
4. 모든 전략의 instrument는 "BTC-USDT"다.
5. 모든 전략의 timeframe은 "${timeframe}"이다.
6. specVersion은 숫자 1이다.
7. direction은 LONG_ONLY, SHORT_ONLY, BOTH 중 하나다.
8. strategyType은 TREND_FOLLOWING, MOMENTUM, MEAN_REVERSION,
   VOLATILITY, VOLUME, PRICE_ACTION, HYBRID 중 하나다.
9. 필드 허용 목록:
   open, high, low, close, volume,
   ema_20, ema_50, ema_200,
   rsi_14, macd, macd_signal, macd_histogram,
   atr_14, volume_sma_20,
   return_1, return_3, return_6, return_24
10. 연산자 허용 목록:
    GT, GTE, LT, LTE, EQ, CROSS_ABOVE, CROSS_BELOW
11. 조건 그룹 logic은 ALL 또는 ANY다.
12. 각 조건 그룹의 conditions는 1~20개다.
13. LONG_ONLY는 entry.long만 사용한다.
14. SHORT_ONLY는 entry.short만 사용한다.
15. BOTH는 entry.long과 entry.short를 모두 사용한다.
16. 손절과 익절 비율은 0.001~0.2다.
17. maxHoldingBars는 1~1000 정수다.
18. positionSizePct는 1~100이다.
19. 미래 데이터나 미래 봉을 참조하지 않는다.
20. 과거 수익이나 승률을 검증한 것처럼 주장하지 않는다.
21. 전략은 연구 후보이며 실제 주문을 실행하지 않는다.
22. 기존 전략과 사실상 동일한 규칙을 이름만 바꿔 만들지 않는다.

각 전략은 다음 구조를 정확히 따른다.

{
  "specVersion": 1,
  "name": "전략 이름",
  "description": "전략 설명",
  "instrument": "BTC-USDT",
  "timeframe": "${timeframe}",
  "direction": "LONG_ONLY",
  "strategyType": "TREND_FOLLOWING",
  "hypothesis": "전략 가설",
  "entry": {
    "long": {
      "logic": "ALL",
      "conditions": [
        {
          "left": {"type": "FIELD", "value": "close"},
          "operator": "GT",
          "right": {"type": "FIELD", "value": "ema_20"}
        }
      ]
    }
  },
  "exit": {
    "stopLossPct": 0.02,
    "takeProfitPct": 0.04,
    "exitOnOppositeSignal": true,
    "maxHoldingBars": 48
  },
  "risk": {
    "positionSizePct": 10
  }
}
`;

  if (generation === 1) {
    return `
${baseRules}

현재는 1세대다.
서로 다른 시장 원리와 진입 논리를 가진 신규 전략 ${candidateCount}개를 생성한다.
추세 추종, 모멘텀, 평균 회귀, 변동성, 거래량, 가격 행동 등을 다양하게 활용한다.

출력 형식:
{
  "candidates": [
    전략 객체
  ]
}
`;
  }

  return `
${baseRules}

현재는 ${generation}세대다.

AI가 직전 세대 전체를 비교 분석한 진단과 부모 후보 전체를 참고해 다음 세대 전략을 생성한다.

개선 원칙:
1. 출력의 parentIndex는 아래 부모 목록의 1부터 시작하는 번호다.
2. 부모 후보는 TRAIN 통과 여부와 무관하게 선택할 수 있다. 탈락 후보의 아이디어를 변형하는 것도 허용한다.
3. 직전 AI 진단의 nextGeneration.hypotheses를 우선 검토하되, 근거가 약하면 무조건 따르지 않는다.
4. VALIDATION 결과는 일반화 실패와 과적합 징후를 진단하는 용도다. VALIDATION 수치에 맞춰 임계값을 미세 조정하지 않는다.
5. 각 후보는 서로 다른 가설 또는 실험 방향을 사용한다.
6. 진입·청산·위험 설정 중 핵심 변경을 명확히 하고, 불필요한 조건을 누적하지 않는다.
7. 부모 전략을 이름만 바꾸거나 숫자만 미세하게 바꿔 복제하지 않는다.
8. TEST 결과나 TEST 구간의 성과는 제공되지 않으며 추측해서는 안 된다.
9. 과거 결과는 미래 성과를 보장하지 않는다.

직전 세대 AI 진단:
${JSON.stringify(analysis ?? {})}

부모 전략 및 TRAIN/VALIDATION 평가:
${JSON.stringify(parents.map((parent, index) => ({
    parentIndex: index + 1,
    candidateId: parent.id,
    strategyName: parent.strategy_name,
    strategyType: parent.strategy_type,
    hypothesis: parent.hypothesis,
    candidateStatus: parent.candidate_status,
    rejectionReason: parent.rejection_reason,
    parameters: parent.parameters,
    entry: parent.entry_rules,
    exit: parent.exit_rules,
    trainMetrics: parent.train_metrics,
    validationMetrics: parent.validation_metrics,
  })))}

출력 형식:
{
  "candidates": [
    {
      "parentIndex": 1,
      "strategy": 전략 객체
    }
  ]
}
`;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) {
    return unauthorizedResearchResponse();
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      return jsonResponse(
        {
          success: false,
          error: 'Gemini API 키가 등록되지 않았습니다.',
        },
        500,
      );
    }

    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        { success: false, error: '요청 JSON이 올바르지 않습니다.' },
        400,
      );
    }

    if (!isRecord(body)) {
      return jsonResponse(
        { success: false, error: '요청 데이터 형식이 올바르지 않습니다.' },
        400,
      );
    }

    const cycleIdValue = body.cycleId;
    const generationValue = body.generation ?? 1;

    if (
      !(
        (typeof cycleIdValue === 'string' && /^[1-9]\d*$/.test(cycleIdValue)) ||
        (typeof cycleIdValue === 'number' &&
          Number.isSafeInteger(cycleIdValue) &&
          cycleIdValue > 0)
      )
    ) {
      return jsonResponse(
        { success: false, error: '올바른 연구 사이클 ID가 필요합니다.' },
        400,
      );
    }

    if (
      typeof generationValue !== 'number' ||
      !Number.isInteger(generationValue) ||
      generationValue < 1 ||
      generationValue > MAX_GENERATION
    ) {
      return jsonResponse(
        { success: false, error: '세대는 1~5 사이의 정수여야 합니다.' },
        400,
      );
    }

    const cycleId = String(cycleIdValue);
    const generation = generationValue;
    const sql = getDatabase();

    const cycles = await sql`
      SELECT
        id,
        cycle_name,
        instrument,
        timeframe,
        status,
        research_config,
        total_candidates
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return jsonResponse(
        { success: false, error: '해당 연구 사이클을 찾을 수 없습니다.' },
        404,
      );
    }

    const cycle = cycles[0] as ResearchCycle;

    if (!['CREATED', 'RUNNING'].includes(cycle.status)) {
      return jsonResponse(
        {
          success: false,
          error: `현재 상태(${cycle.status})에서는 후보를 생성할 수 없습니다.`,
        },
        409,
      );
    }

    if (
      cycle.instrument !== 'BTC-USDT' ||
      !['1H', '4H', '1D'].includes(cycle.timeframe)
    ) {
      return jsonResponse(
        {
          success: false,
          error: '지원하지 않는 연구 대상 또는 시간봉입니다.',
        },
        400,
      );
    }

    const existingGenerationRows = await sql`
      SELECT COUNT(*)::int AS count
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND generation = ${generation}
    `;

    const existingGenerationCount = Number(
      existingGenerationRows[0]?.count ?? 0,
    );

    if (existingGenerationCount > 0) {
      return jsonResponse(
        {
          success: false,
          error: `${generation}세대 후보가 이미 존재합니다. 중복 생성을 방지했습니다.`,
          cycleId,
          generation,
          existingCandidates: existingGenerationCount,
        },
        409,
      );
    }

    const config =
      isRecord(cycle.research_config) ? cycle.research_config : {};

    const requestedCount = Number(config.candidateCount ?? 3);

    const candidateCount =
      Number.isInteger(requestedCount) &&
      requestedCount >= 1 &&
      requestedCount <= MAX_CANDIDATES
        ? requestedCount
        : MAX_CANDIDATES;

    let parents: ParentCandidate[] = [];

    if (generation > 1) {
      const previousGeneration = generation - 1;

      const previousPending = await sql`
        SELECT COUNT(*)::int AS count
        FROM ai_strategy_candidates
        WHERE cycle_id = ${cycleId}
          AND generation = ${previousGeneration}
          AND status = 'GENERATED'
      `;

      if (Number(previousPending[0]?.count ?? 0) > 0) {
        return jsonResponse(
          {
            success: false,
            error: `${previousGeneration}세대 후보 평가가 아직 완료되지 않았습니다.`,
          },
          409,
        );
      }

      const parentRows = await sql`
        SELECT
          c.id,
          c.strategy_name,
          c.strategy_type,
          c.hypothesis,
          c.parameters,
          c.entry_rules,
          c.exit_rules,
          c.status AS candidate_status,
          c.rejection_reason,
          train.metrics AS train_metrics,
          validation.metrics AS validation_metrics
        FROM ai_strategy_candidates c
        LEFT JOIN LATERAL (
          SELECT metrics
          FROM ai_strategy_evaluations
          WHERE candidate_id = c.id
            AND dataset_role = 'TRAIN'
            AND evaluation_stage = 'TRAINING'
          ORDER BY created_at DESC
          LIMIT 1
        ) train ON TRUE
        LEFT JOIN LATERAL (
          SELECT metrics
          FROM ai_strategy_evaluations
          WHERE candidate_id = c.id
            AND dataset_role = 'VALIDATION'
            AND evaluation_stage = 'VALIDATION'
          ORDER BY created_at DESC
          LIMIT 1
        ) validation ON TRUE
        WHERE c.cycle_id = ${cycleId}
          AND c.generation = ${previousGeneration}
          AND c.status IN ('PASSED', 'REJECTED')
        ORDER BY
          CASE WHEN c.status = 'PASSED' THEN 0 ELSE 1 END,
          (train.metrics->>'profitFactor')::numeric DESC NULLS LAST,
          (train.metrics->>'totalReturnPct')::numeric DESC NULLS LAST
        LIMIT ${MAX_CANDIDATES}
      `;

      parents = parentRows.map((row) => ({
        id: String(row.id),
        strategy_name: String(row.strategy_name),
        strategy_type: String(row.strategy_type),
        hypothesis: row.hypothesis ? String(row.hypothesis) : null,
        parameters: isRecord(row.parameters) ? row.parameters : {},
        entry_rules: isRecord(row.entry_rules) ? row.entry_rules : {},
        exit_rules: isRecord(row.exit_rules) ? row.exit_rules : {},
        train_metrics: isRecord(row.train_metrics) ? row.train_metrics : {},
        validation_metrics: isRecord(row.validation_metrics) ? row.validation_metrics : {},
        candidate_status: String(row.candidate_status),
        rejection_reason: row.rejection_reason ? String(row.rejection_reason) : null,
      }));

      if (parents.length === 0) {
        return jsonResponse(
          {
            success: false,
            error:
              '이전 세대에서 평가가 완료된 후보가 없어 개선 전략을 만들 수 없습니다.',
          },
          422,
        );
      }
    }

    const existingRows = await sql`
      SELECT
        strategy_name,
        strategy_type,
        parameters,
        entry_rules,
        exit_rules
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
    `;

    const seenFingerprints = new Set<string>();
    const seenNames = new Set<string>();

    for (const row of existingRows) {
      const parameters = isRecord(row.parameters) ? row.parameters : {};

      seenNames.add(String(row.strategy_name).trim().toLowerCase());

      seenFingerprints.add(stableStringify({
        direction: parameters.direction,
        strategyType: row.strategy_type,
        entry: row.entry_rules,
        exit: row.exit_rules,
        risk: parameters.risk,
      }));
    }

    const runRows = await sql`
      SELECT research_config
      FROM ai_research_runs
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const runConfig = isRecord(runRows[0]?.research_config) ? runRows[0].research_config : {};
    const autonomous = isRecord(runConfig.autonomousResearch) ? runConfig.autonomousResearch : {};
    const analyses = isRecord(autonomous.analyses) ? autonomous.analyses : {};
    const previousAnalysis = generation > 1 && isRecord(analyses[String(generation - 1)])
      ? analyses[String(generation - 1)] as Record<string, unknown>
      : null;

    if (generation > 1 && !previousAnalysis) {
      return jsonResponse({ success: false, error: '이전 세대 AI 분석이 없어 다음 후보를 생성할 수 없습니다.' }, 409);
    }

    const systemInstruction = buildSystemInstruction(
      cycle.timeframe,
      candidateCount,
      generation,
      parents,
      previousAnalysis,
    );

    await sql`
      UPDATE ai_research_cycles
      SET
        status = 'RUNNING',
        started_at = COALESCE(started_at, NOW())
      WHERE id = ${cycleId}
    `;

    const requestPayload = {
      systemInstruction: {
        parts: [{ text: systemInstruction }],
      },
      contents: [
        {
          role: 'user',
          parts: [{
            text:
              `BTC-USDT ${cycle.timeframe} ${generation}세대 전략 후보 ` +
              `${candidateCount}개를 생성해라. JSON 출력 규칙을 지켜라.`,
          }],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 7000,
        thinkingConfig: { thinkingLevel: 'LOW' },
      },
    };

    const responseText = await requestGeminiWithRetry(
      apiKey,
      requestPayload,
      sql,
      cycleId,
    );

    let geminiData: {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string }>;
        };
      }>;
    };

    try {
      geminiData = JSON.parse(responseText);
    } catch {
      throw new Error('Gemini 응답을 JSON으로 해석할 수 없습니다.');
    }

    const generatedText =
      geminiData.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? '')
        .join('')
        .trim() ?? '';

    if (!generatedText) {
      throw new Error('Gemini가 전략 후보를 반환하지 않았습니다.');
    }

    const jsonText = extractJson(generatedText);

    if (!jsonText) {
      throw new Error('Gemini 전략 결과가 올바른 JSON 형식이 아닙니다.');
    }

    const generated = JSON.parse(jsonText) as {
      candidates?: unknown[];
    };

    if (!Array.isArray(generated.candidates)) {
      throw new Error('전략 후보 배열이 존재하지 않습니다.');
    }

    const savedCandidates: Array<{
      id: string;
      name: string;
      strategyType: string;
      generation: number;
      parentCandidateId: string | null;
    }> = [];

    const rejectedCandidates: Array<{
      index: number;
      errors: string[];
    }> = [];

    for (let index = 0; index < generated.candidates.length; index++) {
      const rawItem = generated.candidates[index];

      let rawStrategy: unknown = rawItem;
      let parentCandidateId: string | null = null;

      if (generation > 1) {
        if (!isRecord(rawItem)) {
          rejectedCandidates.push({
            index: index + 1,
            errors: ['개선 후보 형식이 올바르지 않습니다.'],
          });
          continue;
        }

        const item = rawItem as GeneratedItem;
        const parentIndex = item.parentIndex;

        if (
          typeof parentIndex !== 'number' ||
          !Number.isInteger(parentIndex) ||
          parentIndex < 1 ||
          parentIndex > parents.length
        ) {
          rejectedCandidates.push({
            index: index + 1,
            errors: ['유효하지 않은 부모 전략 번호입니다.'],
          });
          continue;
        }

        rawStrategy = item.strategy;
        parentCandidateId = parents[parentIndex - 1].id;
      }

      const validation = validateStrategySpec(rawStrategy);

      if (!validation.valid || !validation.strategy) {
        rejectedCandidates.push({
          index: index + 1,
          errors: validation.errors,
        });
        continue;
      }

      const strategy = validation.strategy;

      if (
        strategy.instrument !== cycle.instrument ||
        strategy.timeframe !== cycle.timeframe
      ) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['연구 사이클의 대상 또는 시간봉과 일치하지 않습니다.'],
        });
        continue;
      }

      const normalizedName = strategy.name.trim().toLowerCase();

      if (seenNames.has(normalizedName)) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['연구 사이클 내 중복된 전략 이름입니다.'],
        });
        continue;
      }

      const fingerprint = strategyFingerprint(strategy);

      if (seenFingerprints.has(fingerprint)) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['연구 사이클 내 기존 후보와 규칙이 동일합니다.'],
        });
        continue;
      }

      seenNames.add(normalizedName);
      seenFingerprints.add(fingerprint);

      const parameters = {
        specVersion: strategy.specVersion,
        description: strategy.description,
        direction: strategy.direction,
        timeframe: strategy.timeframe,
        risk: strategy.risk,
      };

      const inserted = await sql`
        INSERT INTO ai_strategy_candidates (
          cycle_id,
          parent_candidate_id,
          strategy_name,
          strategy_version,
          generation,
          strategy_type,
          hypothesis,
          parameters,
          entry_rules,
          exit_rules,
          status,
          created_at,
          updated_at
        )
        VALUES (
          ${cycleId},
          ${parentCandidateId},
          ${strategy.name},
          ${String(STRATEGY_SPEC_VERSION)},
          ${generation},
          ${strategy.strategyType},
          ${strategy.hypothesis},
          ${JSON.stringify(parameters)}::jsonb,
          ${JSON.stringify(strategy.entry)}::jsonb,
          ${JSON.stringify(strategy.exit)}::jsonb,
          'GENERATED',
          NOW(),
          NOW()
        )
        RETURNING id, strategy_name, strategy_type
      `;

      const saved = inserted[0];

      savedCandidates.push({
        id: String(saved.id),
        name: String(saved.strategy_name),
        strategyType: String(saved.strategy_type),
        generation,
        parentCandidateId,
      });
    }

    if (savedCandidates.length > 0) {
      await sql`
        UPDATE ai_research_cycles
        SET total_candidates = (
          SELECT COUNT(*)::int
          FROM ai_strategy_candidates
          WHERE cycle_id = ${cycleId}
        )
        WHERE id = ${cycleId}
      `;
    }

    if (savedCandidates.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: '검증 및 중복 검사를 통과한 전략 후보가 없습니다.',
          cycleId,
          generation,
          generatedCount: generated.candidates.length,
          savedCount: 0,
          rejectedCandidates,
        },
        422,
      );
    }

    return jsonResponse({
      success: true,
      message: `${generation}세대 전략 후보 생성 및 저장이 완료되었습니다.`,
      cycleId,
      generation,
      requestedCount: candidateCount,
      generatedCount: generated.candidates.length,
      savedCount: savedCandidates.length,
      rejectedCount: rejectedCandidates.length,
      candidates: savedCandidates,
      rejectedCandidates,
      status: 'RUNNING',
    });
  } catch (error) {
    console.error('AI research generation error:', error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'AI 전략 생성 중 서버 오류가 발생했습니다.',
      },
      500,
    );
  }
}
