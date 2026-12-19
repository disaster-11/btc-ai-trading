
import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  buildMarketSignaturePayload,
  type MarketIntegrityPayload,
} from '../../../lib/market-integrity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_REQUEST_SIZE = 1_000_000;
const REQUEST_TIMEOUT_MS = 150_000;
const MAX_RETRIES = 2;
const RETRY_DELAYS_MS = [1500, 3000];

type MarketData = {
  [key: string]: unknown;
  integrity?: MarketIntegrityPayload | null;
  candles?: Record<string, unknown>;
  updatedAt?: string;
};

type AnalysisResult = {
  verdict: 'LONG' | 'SHORT' | 'WAIT';
  confidence: number;
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
  bullishReasons: string[];
  bearishReasons: string[];
  timeframeAnalysis: {
    weekly: string;
    daily: string;
    fourHour: string;
    oneHour: string;
  };
  entryConditions: string[];
  stopLoss: string;
  takeProfit: string;
  invalidation: string;
  alternativeScenario: string;
};

function waitResult(message: string): AnalysisResult {
  return {
    verdict: 'WAIT',
    confidence: 0,
    risk: 'HIGH',
    summary: message,
    bullishReasons: [],
    bearishReasons: [],
    timeframeAnalysis: {
      weekly: '분석 불가',
      daily: '분석 불가',
      fourHour: '분석 불가',
      oneHour: '분석 불가',
    },
    entryConditions: [],
    stopLoss: '제시하지 않음',
    takeProfit: '제시하지 않음',
    invalidation: '데이터 확인 후 판단',
    alternativeScenario: '분석 데이터가 충분하지 않습니다.',
  };
}

function jsonResponse(result: AnalysisResult, status = 200) {
  return NextResponse.json(result, { status });
}

function verifySignature(
  market: MarketData,
  integrity: MarketIntegrityPayload | null,
): boolean {
  const secret = process.env.MARKET_SIGNING_SECRET;

  if (!secret || secret.length < 32 || !integrity) {
    return false;
  }

  if (
    integrity.algorithm !== 'HMAC-SHA256' ||
    typeof integrity.issuedAt !== 'string' ||
    typeof integrity.expiresAt !== 'string' ||
    typeof integrity.signature !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(integrity.signature)
  ) {
    return false;
  }

  const issuedAt = Date.parse(integrity.issuedAt);
  const expiresAt = Date.parse(integrity.expiresAt);
  const now = Date.now();

  if (
    !Number.isFinite(issuedAt) ||
    !Number.isFinite(expiresAt) ||
    issuedAt > now + 60_000 ||
    expiresAt <= now ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > 15 * 60_000 ||
    now - issuedAt > 16 * 60_000
  ) {
    return false;
  }

  const { integrity: _ignored, ...marketData } = market;

  try {
    const payload = buildMarketSignaturePayload(
      marketData,
      integrity.issuedAt,
      integrity.expiresAt,
    );

    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(payload)
      .digest('hex');

    const expected = Buffer.from(expectedSignature, 'hex');
    const received = Buffer.from(integrity.signature, 'hex');

    return (
      expected.length === received.length &&
      expected.length > 0 &&
      crypto.timingSafeEqual(expected, received)
    );
  } catch (error) {
    console.error('Market signature verification error:', error);
    return false;
  }
}

function hasRequiredCandles(market: MarketData): boolean {
  if (
    !market.candles ||
    typeof market.candles !== 'object' ||
    Array.isArray(market.candles)
  ) {
    return false;
  }

  const candles = market.candles;

  const findTimeframe = (timeframe: string) => {
    const key = Object.keys(candles).find(
      (item) =>
        item.toLowerCase() === timeframe ||
        item.toLowerCase().startsWith(timeframe),
    );

    return key ? candles[key] : undefined;
  };

  const requiredTimeframes = [
    findTimeframe('1w'),
    findTimeframe('1d'),
    findTimeframe('4h'),
    findTimeframe('1h'),
  ];

  return requiredTimeframes.every((data) => {
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data)
    ) {
      return false;
    }

    const candle = data as Record<string, unknown>;

    return (
      typeof candle.close === 'number' &&
      Number.isFinite(candle.close) &&
      candle.close > 0 &&
      typeof candle.rsi === 'number' &&
      Number.isFinite(candle.rsi) &&
      candle.rsi >= 0 &&
      candle.rsi <= 100 &&
      typeof candle.ema20 === 'number' &&
      Number.isFinite(candle.ema20) &&
      candle.ema20 > 0 &&
      typeof candle.ema50 === 'number' &&
      Number.isFinite(candle.ema50) &&
      candle.ema50 > 0
    );
  });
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
    // JSON 객체 부분을 추가로 확인한다.
  }

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');

  if (start === -1 || end <= start) {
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

function toText(
  value: unknown,
  fallback = '분석 자료 부족',
): string {
  if (typeof value === 'string' && value.trim()) {
    return value.trim().slice(0, 2000);
  }

  return fallback;
}

function toStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  if (
    !value.every(
      (item) =>
        typeof item === 'string' &&
        item.trim().length > 0,
    )
  ) {
    return null;
  }

  return value
    .slice(0, 5)
    .map((item: string) => item.trim().slice(0, 500));
}

function parseGeminiResult(
  text: string,
): AnalysisResult | null {
  try {
    const jsonText = extractJson(text);

    if (!jsonText) {
      console.error('Gemini response does not contain valid JSON.');
      return null;
    }

    const parsed: unknown = JSON.parse(jsonText);

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return null;
    }

    const data = parsed as Record<string, unknown>;

    const verdict = String(data.verdict ?? '')
      .trim()
      .toUpperCase();

    if (!['LONG', 'SHORT', 'WAIT'].includes(verdict)) {
      console.error('Invalid Gemini verdict:', data.verdict);
      return null;
    }

    if (
      typeof data.confidence !== 'number' ||
      !Number.isFinite(data.confidence) ||
      data.confidence < 0 ||
      data.confidence > 100
    ) {
      console.error('Invalid Gemini confidence.');
      return null;
    }

    const rawRisk = String(data.risk ?? '')
      .trim()
      .toUpperCase();

    if (!['LOW', 'MEDIUM', 'HIGH'].includes(rawRisk)) {
      console.error('Invalid Gemini risk:', data.risk);
      return null;
    }

    const timeframe =
      data.timeframeAnalysis &&
      typeof data.timeframeAnalysis === 'object' &&
      !Array.isArray(data.timeframeAnalysis)
        ? data.timeframeAnalysis as Record<string, unknown>
        : null;

    if (!timeframe) {
      console.error('Missing Gemini timeframeAnalysis.');
      return null;
    }

    const bullishReasons = toStringArray(data.bullishReasons);
    const bearishReasons = toStringArray(data.bearishReasons);
    const entryConditions = toStringArray(data.entryConditions);

    if (
      !bullishReasons ||
      !bearishReasons ||
      !entryConditions
    ) {
      console.error('Invalid Gemini reason or condition arrays.');
      return null;
    }

    const requiredTexts = [
      data.summary,
      timeframe.weekly,
      timeframe.daily,
      timeframe.fourHour,
      timeframe.oneHour,
      data.stopLoss,
      data.takeProfit,
      data.invalidation,
      data.alternativeScenario,
    ];

    if (
      !requiredTexts.every(
        (value) =>
          typeof value === 'string' &&
          value.trim().length > 0,
      )
    ) {
      console.error('Gemini response is missing required text fields.');
      return null;
    }

    return {
      verdict: verdict as AnalysisResult['verdict'],
      confidence: Math.round(data.confidence),
      risk: rawRisk as AnalysisResult['risk'],
      summary: toText(data.summary),
      bullishReasons,
      bearishReasons,
      timeframeAnalysis: {
        weekly: toText(timeframe.weekly),
        daily: toText(timeframe.daily),
        fourHour: toText(timeframe.fourHour),
        oneHour: toText(timeframe.oneHour),
      },
      entryConditions,
      stopLoss: toText(data.stopLoss),
      takeProfit: toText(data.takeProfit),
      invalidation: toText(data.invalidation),
      alternativeScenario: toText(data.alternativeScenario),
    };
  } catch (error) {
    console.error('Gemini JSON parsing error:', error);
    return null;
  }
}

function waitBeforeRetry(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Analysis timeout'));
      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Analysis timeout'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function getRetryDelay(
  response: Response,
  retryIndex: number,
): number {
  const retryAfter = response.headers.get('retry-after');

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 5000);
    }

    const date = Date.parse(retryAfter);

    if (Number.isFinite(date)) {
      return Math.min(Math.max(date - Date.now(), 0), 5000);
    }
  }

  return RETRY_DELAYS_MS[retryIndex] ?? 3000;
}

export async function POST(request: NextRequest) {
  const controller = new AbortController();

  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      return jsonResponse(
        waitResult('Gemini API 키가 서버에 등록되지 않았습니다.'),
        500,
      );
    }

    const contentLength = Number(
      request.headers.get('content-length') ?? 0,
    );

    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_REQUEST_SIZE
    ) {
      return jsonResponse(
        waitResult('전달된 시장 데이터의 크기가 너무 큽니다.'),
        413,
      );
    }

    const body = await request.json();

    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body)
    ) {
      return jsonResponse(
        waitResult('요청 데이터 형식이 올바르지 않습니다.'),
        400,
      );
    }

    const market = body.market as MarketData | undefined;

    const integrity =
      (body.integrity as MarketIntegrityPayload | null) ??
      market?.integrity ??
      null;

    if (!market || typeof market !== 'object') {
      return jsonResponse(
        waitResult('시장 데이터가 전달되지 않았습니다.'),
        400,
      );
    }

    if (!verifySignature(market, integrity)) {
      return jsonResponse(
        waitResult(
          '시장 데이터의 서명 검증에 실패했거나 데이터가 만료되었습니다. 새로고침 후 다시 시도해 주세요.',
        ),
        400,
      );
    }

    if (!hasRequiredCandles(market)) {
      return jsonResponse(
        waitResult(
          '주봉, 일봉, 4시간봉, 1시간봉 중 필수 데이터가 부족하거나 올바르지 않습니다.',
        ),
        400,
      );
    }

    const updatedAt = Date.parse(
      String(market.updatedAt ?? ''),
    );

    if (
      !Number.isFinite(updatedAt) ||
      Date.now() - updatedAt > 15 * 60_000 ||
      updatedAt > Date.now() + 60_000
    ) {
      return jsonResponse(
        waitResult(
          '시장 데이터가 오래되었거나 갱신 시간을 확인할 수 없습니다.',
        ),
        400,
      );
    }

    const systemInstruction = `
너는 암호화폐 시장을 분석하는 보조 AI다.
분석 대상은 BTC-USDT-SWAP이다.
전달된 시장 데이터만 사용한다.

반드시 지켜야 할 규칙:

1. 데이터에 없는 가격, 지표, 거래량, 지지선, 저항선을 절대 만들어내지 않는다.
2. 주봉, 일봉, 4시간봉, 1시간봉을 모두 분석한다.
3. 각 시간봉의 종가, RSI, EMA20, EMA50을 정확히 구분한다.
4. 파생상품 데이터가 있다면 펀딩비, 미결제약정, 롱숏 비율을 참고한다.
5. 파생상품 지표 하나만으로 LONG 또는 SHORT를 결정하지 않는다.
6. 시간봉 간 방향이 충돌하거나 근거가 부족하면 WAIT를 선택한다.
7. 진입 조건은 확인해야 할 조건으로 제시한다.
8. 손절과 익절 가격을 데이터로 계산할 수 없으면 "제시하지 않음"이라고 쓴다.
9. 수익을 보장하거나 확정적으로 표현하지 않는다.
10. 실제 주문을 실행하거나 주문 API를 호출하지 않는다.
11. 실제 데이터에 없는 다이버전스, 거래량 급증, 지지선, 저항선을 관측했다고 주장하지 않는다.
12. 가격이나 지표를 언급할 때는 전달된 데이터에 존재하는 값만 사용한다.
13. 신뢰도는 실제 승률이나 수익 확률이 아니다.
14. 신뢰도는 시간봉 간 방향 일치도와 근거의 충실도를 나타내는 참고 점수다.
15. 데이터가 불완전하거나 지표 간 충돌이 크면 신뢰도를 낮춘다.
16. 반드시 한국어로 작성한다.
17. JSON 이외의 설명이나 마크다운을 반환하지 않는다.
18. 모든 필수 JSON 항목을 빠뜨리지 않는다.

반드시 아래 JSON 구조를 사용한다.

{
  "verdict": "LONG",
  "confidence": 50,
  "risk": "HIGH",
  "summary": "종합 분석",
  "bullishReasons": ["상승 근거"],
  "bearishReasons": ["하락 근거"],
  "timeframeAnalysis": {
    "weekly": "주봉 분석",
    "daily": "일봉 분석",
    "fourHour": "4시간봉 분석",
    "oneHour": "1시간봉 분석"
  },
  "entryConditions": ["진입 전 확인 조건"],
  "stopLoss": "제시하지 않음",
  "takeProfit": "제시하지 않음",
  "invalidation": "분석 무효화 조건",
  "alternativeScenario": "반대 시나리오"
}

verdict는 LONG, SHORT, WAIT 중 하나만 사용한다.
risk는 LOW, MEDIUM, HIGH 중 하나만 사용한다.
confidence는 0부터 100 사이의 정수다.
`;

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
                '다음은 서버에서 수집하고 서명 검증한 BTC 시장 데이터다. 이 데이터만 분석해라.\n\n' +
                JSON.stringify(market),
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 2000,
        thinkingConfig: {
          thinkingLevel: 'LOW',
        },
      },
    };

    timeout = setTimeout(() => {
      console.error(
        `Gemini request exceeded ${REQUEST_TIMEOUT_MS}ms.`,
      );
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    let responseText = '';
    let responseStatus = 0;
    let finalResponse: Response | null = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (controller.signal.aborted) {
        throw new Error('Analysis timeout');
      }

      let geminiResponse: Response;

      try {
        geminiResponse = await fetch(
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

        responseStatus = geminiResponse.status;
        finalResponse = geminiResponse;

        responseText = await geminiResponse.text();
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error('Analysis timeout');
        }

        console.error('Gemini network request failed:', error);
        throw error;
      }

      const shouldRetry =
        (responseStatus === 429 || responseStatus === 503) &&
        attempt < MAX_RETRIES;

      if (!shouldRetry) {
        break;
      }

      const delay = getRetryDelay(geminiResponse, attempt);

      console.warn(
        `Gemini temporary error ${responseStatus}. Retry ${attempt + 1}/${MAX_RETRIES} after ${delay}ms.`,
      );

      await waitBeforeRetry(delay, controller.signal);
    }

    if (!finalResponse) {
      return jsonResponse(
        waitResult('Gemini 분석 서버에 연결하지 못했습니다.'),
        502,
      );
    }

    if (responseStatus < 200 || responseStatus >= 300) {
      console.error(
        'Gemini API error:',
        responseStatus,
        responseText.slice(0, 2000),
      );

      if (responseStatus === 429) {
        return jsonResponse(
          waitResult(
            'Gemini 요청 한도에 도달했습니다. 잠시 기다린 후 다시 시도해 주세요.',
          ),
          502,
        );
      }

      if (responseStatus === 503) {
        return jsonResponse(
          waitResult(
            'Gemini 분석 서버의 요청이 많아 응답하지 못했습니다. 잠시 후 다시 시도해 주세요.',
          ),
          502,
        );
      }

      return jsonResponse(
        waitResult(
          'Gemini 분석 서버에서 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.',
        ),
        502,
      );
    }

    let geminiData: {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
          }>;
        };
        finishReason?: string;
      }>;
      promptFeedback?: {
        blockReason?: string;
      };
    };

    try {
      geminiData = JSON.parse(responseText);
    } catch {
      console.error(
        'Gemini API returned invalid response JSON:',
        responseText.slice(0, 2000),
      );

      return jsonResponse(
        waitResult('Gemini 서버 응답을 해석할 수 없습니다.'),
        502,
      );
    }

    const candidate = geminiData.candidates?.[0];

    const generatedText =
      candidate?.content?.parts
        ?.map((part) => part.text ?? '')
        .join('')
        .trim() ?? '';

    if (!generatedText) {
      console.error(
        'Gemini returned empty content.',
        {
          finishReason: candidate?.finishReason,
          promptFeedback: geminiData.promptFeedback,
        },
      );

      return jsonResponse(
        waitResult(
          'AI가 분석 결과를 반환하지 않았습니다. 다시 시도해 주세요.',
        ),
        502,
      );
    }

    const result = parseGeminiResult(generatedText);

    if (!result) {
      console.error(
        'Gemini analysis result could not be parsed or validated.',
      );

      return jsonResponse(
        waitResult(
          'AI 분석 결과의 형식이 올바르지 않습니다. 다시 시도해 주세요.',
        ),
        502,
      );
    }

    return jsonResponse(result);
  } catch (error) {
    console.error('Analysis route error:', error);

    if (
      controller.signal.aborted ||
      (error instanceof Error &&
        (error.name === 'AbortError' ||
          error.message === 'Analysis timeout'))
    ) {
      return jsonResponse(
        waitResult(
          'AI 분석 시간이 초과되었습니다. Gemini 응답이 지연되고 있습니다. 잠시 후 다시 시도해 주세요.',
        ),
        504,
      );
    }

    return jsonResponse(
      waitResult('분석 중 서버 오류가 발생했습니다.'),
      500,
    );
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
