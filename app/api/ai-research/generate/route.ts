
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  STRATEGY_SPEC_VERSION,
  validateStrategySpec,
  type StrategySpec,
} from '../../../../lib/strategy-spec';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const GEMINI_MODEL = 'gemini-3.8-flash';
const REQUEST_TIMEOUT_MS = 150_000;
const MAX_CANDIDATES = 10;

type ResearchCycle = {
  id: string;
  cycle_name: string;
  instrument: string;
  timeframe: string;
  status: string;
  research_config: Record<string, unknown>;
  total_candidates: number;
};

type GeneratedResponse = {
  candidates?: unknown[];
};

function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(data, { status });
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

    if (start < 0 || end <= start) {
      return null;
    }

    const candidate = cleaned.slice(start, end + 1);

    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      return null;
    }
  }
}

function buildSystemInstruction(
  timeframe: string,
  candidateCount: number,
): string {
  return `
너는 BTC-USDT 자동매매 전략을 연구하는 퀀트 전략 연구 AI다.

목표:
서로 다른 시장 원리와 진입 논리를 가진 전략 후보 ${candidateCount}개를 생성한다.

모든 전략은 다음 조건을 반드시 지켜야 한다.

1. 출력은 JSON 객체 하나만 반환한다.
2. 마크다운이나 코드 블록, 설명을 JSON 바깥에 추가하지 않는다.
3. candidates 배열에 정확히 ${candidateCount}개의 전략을 넣는다.
4. 모든 전략의 instrument는 "BTC-USDT"다.
5. 모든 전략의 timeframe은 "${timeframe}"이다.
6. specVersion은 숫자 1이다.
7. direction은 "LONG_ONLY", "SHORT_ONLY", "BOTH" 중 하나다.
8. strategyType은 다음 중 하나다.
   "TREND_FOLLOWING", "MOMENTUM", "MEAN_REVERSION",
   "VOLATILITY", "VOLUME", "PRICE_ACTION", "HYBRID"
9. 필드 이름은 아래 허용 목록에서만 선택한다.
   open, high, low, close, volume,
   ema_20, ema_50, ema_200,
   rsi_14, macd, macd_signal, macd_histogram,
   atr_14, volume_sma_20,
   return_1, return_3, return_6, return_24
10. 연산자는 GT, GTE, LT, LTE, EQ, CROSS_ABOVE, CROSS_BELOW만 사용한다.
11. 각 진입 조건 그룹의 logic은 ALL 또는 ANY다.
12. 각 진입 조건 그룹에는 1~20개의 conditions가 있어야 한다.
13. LONG_ONLY는 entry.long만 사용한다.
14. SHORT_ONLY는 entry.short만 사용한다.
15. BOTH는 entry.long과 entry.short를 모두 사용한다.
16. 조건의 left와 right는 FIELD 또는 NUMBER 형태다.
17. FIELD 예시: {"type":"FIELD","value":"close"}
18. NUMBER 예시: {"type":"NUMBER","value":50}
19. 손절 stopLossPct와 익절 takeProfitPct는 0.001~0.2 사이의 비율이다.
    예: 0.02는 2%다.
20. maxHoldingBars는 1~1000 사이의 정수다.
21. positionSizePct는 1~100 사이의 숫자다.
22. 이름은 1~80자, 설명은 1~500자, 가설은 1~1000자다.
23. 모든 숫자는 유한한 숫자여야 한다.
24. 미래 데이터를 참조하거나 미래 봉을 미리 아는 조건을 만들지 않는다.
25. 서로 사실상 동일한 전략을 이름만 바꿔 반복하지 않는다.
26. 추세 추종, 모멘텀, 평균 회귀, 변동성, 거래량, 가격 행동 등
    서로 다른 가설을 활용해 전략을 다양화한다.
27. 과거 수익이나 승률을 실제로 검증한 것처럼 주장하지 않는다.
28. 전략은 연구 후보일 뿐이며 실제 주문을 실행하지 않는다.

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

BOTH 방향의 경우 entry에 long과 short 그룹을 모두 넣는다.
SHORT_ONLY의 경우 entry.short만 넣는다.

반드시 아래 최상위 구조를 사용한다.

{
  "candidates": [
    전략 객체
  ]
}
`;
}

export async function POST(request: NextRequest) {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      return jsonResponse(
        { success: false, error: 'Gemini API 키가 등록되지 않았습니다.' },
        500,
      );
    }

    const body: unknown = await request.json();

    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    ) {
      return jsonResponse(
        { success: false, error: '요청 데이터 형식이 올바르지 않습니다.' },
        400,
      );
    }

    const cycleIdValue = (body as Record<string, unknown>).cycleId;

    if (
      !(
        (typeof cycleIdValue === 'string' &&
          /^\d+$/.test(cycleIdValue)) ||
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

    const cycleId = String(cycleIdValue);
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
        { success: false, error: '지원하지 않는 연구 대상 또는 시간봉입니다.' },
        400,
      );
    }

    const existing = await sql`
      SELECT COUNT(*)::int AS count
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
    `;

    const existingCount = Number(existing[0]?.count ?? 0);

    if (existingCount > 0) {
      return jsonResponse(
        {
          success: false,
          error: '이 연구 사이클에는 이미 전략 후보가 저장되어 있습니다. 중복 생성을 방지했습니다.',
          cycleId,
          existingCandidates: existingCount,
        },
        409,
      );
    }

    const config =
      cycle.research_config &&
      typeof cycle.research_config === 'object'
        ? cycle.research_config
        : {};

    const requestedCount = Number(config.candidateCount ?? 10);

    const candidateCount =
      Number.isInteger(requestedCount) &&
      requestedCount >= 1 &&
      requestedCount <= MAX_CANDIDATES
        ? requestedCount
        : MAX_CANDIDATES;

    await sql`
      UPDATE ai_research_cycles
      SET
        status = 'RUNNING',
        started_at = COALESCE(started_at, NOW())
      WHERE id = ${cycleId}
    `;

    const systemInstruction = buildSystemInstruction(
      cycle.timeframe,
      candidateCount,
    );

    const requestPayload = {
      systemInstruction: {
        parts: [{ text: systemInstruction }],
      },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                `BTC-USDT ${cycle.timeframe} 전략 후보 ${candidateCount}개를 생성해라. ` +
                '서로 다른 가설과 진입 논리를 사용하고 지정된 JSON 규격을 엄격히 지켜라.',
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 12000,
        temperature: 0.8,
      },
    };

    timeout = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    const geminiResponse = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(requestPayload),
        signal: controller.signal,
      },
    );

    const responseText = await geminiResponse.text();

    if (!geminiResponse.ok) {
      console.error(
        'Gemini candidate generation error:',
        geminiResponse.status,
        responseText.slice(0, 1500),
      );

      throw new Error(
        geminiResponse.status === 429
          ? 'Gemini 요청 한도에 도달했습니다.'
          : 'Gemini 전략 생성 요청에 실패했습니다.',
      );
    }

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

    const generated: GeneratedResponse = JSON.parse(jsonText);

    if (!Array.isArray(generated.candidates)) {
      throw new Error('전략 후보 배열이 존재하지 않습니다.');
    }

    const savedCandidates: Array<{
      id: string;
      name: string;
      strategyType: string;
    }> = [];

    const rejectedCandidates: Array<{
      index: number;
      errors: string[];
    }> = [];

    const seenStrategies = new Set<string>();
    const seenNames = new Set<string>();

    for (
      let index = 0;
      index < generated.candidates.length;
      index++
    ) {
      const rawCandidate = generated.candidates[index];

      const validation = validateStrategySpec(rawCandidate);

      if (!validation.valid || !validation.strategy) {
        rejectedCandidates.push({
          index: index + 1,
          errors: validation.errors,
        });
        continue;
      }

      const strategy: StrategySpec = validation.strategy;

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
          errors: ['중복된 전략 이름입니다.'],
        });
        continue;
      }

      const strategyFingerprint = JSON.stringify({
        direction: strategy.direction,
        strategyType: strategy.strategyType,
        entry: strategy.entry,
        exit: strategy.exit,
        risk: strategy.risk,
      });

      if (seenStrategies.has(strategyFingerprint)) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['기존 후보와 진입 및 청산 규칙이 동일합니다.'],
        });
        continue;
      }

      seenNames.add(normalizedName);
      seenStrategies.add(strategyFingerprint);

      const parameters = {
        specVersion: strategy.specVersion,
        description: strategy.description,
        direction: strategy.direction,
        risk: strategy.risk,
      };

      const inserted = await sql`
        INSERT INTO ai_strategy_candidates (
          cycle_id,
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
          ${strategy.name},
          ${String(STRATEGY_SPEC_VERSION)},
          1,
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
      });
    }

    await sql`
      UPDATE ai_research_cycles
      SET
        total_candidates = ${savedCandidates.length},
        completed_candidates = 0
      WHERE id = ${cycleId}
    `;

    if (savedCandidates.length === 0) {
      await sql`
        UPDATE ai_research_cycles
        SET status = 'FAILED'
        WHERE id = ${cycleId}
      `;

      return jsonResponse(
        {
          success: false,
          error: '검증을 통과한 전략 후보가 없습니다.',
          cycleId,
          generatedCount: generated.candidates.length,
          savedCount: 0,
          rejectedCandidates,
        },
        422,
      );
    }

    return jsonResponse({
      success: true,
      message: 'AI 전략 후보 생성 및 데이터베이스 저장이 완료되었습니다.',
      cycleId,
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

    if (controller.signal.aborted) {
      return jsonResponse(
        { success: false, error: 'AI 전략 생성 시간이 초과되었습니다.' },
        504,
      );
    }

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
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
