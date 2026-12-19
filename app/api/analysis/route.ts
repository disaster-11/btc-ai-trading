
import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  buildMarketSignaturePayload,
  type MarketIntegrityPayload,
} from '../../../lib/market-integrity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_REQUEST_SIZE = 1_000_000;
const REQUEST_TIMEOUT_MS = 60_000;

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

function jsonResponse(
  result: AnalysisResult,
  status = 200,
) {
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
    typeof integrity.signature !== 'string'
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

  let expectedSignature: string;

  try {
    const payload = buildMarketSignaturePayload(
      marketData,
      integrity.issuedAt,
      integrity.expiresAt,
    );

    expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(payload)
      .digest('hex');
  } catch {
    return false;
  }

  const expected = Buffer.from(expectedSignature, 'hex');
  const received = Buffer.from(integrity.signature, 'hex');

  return (
    expected.length === received.length &&
    expected.length > 0 &&
    crypto.timingSafeEqual(expected, received)
  );
}

// 수정된 시간봉 데이터 검사
function hasRequiredCandles(market: MarketData): boolean {
  if (!market.candles || typeof market.candles !== 'object') {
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

function parseGeminiResult(text: string): AnalysisResult | null {
  try {
    const cleaned = text
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();

    const parsed = JSON.parse(cleaned);

    const validVerdict = ['LONG', 'SHORT', 'WAIT'].includes(
      parsed.verdict,
    );

    if (!validVerdict) return null;

    const confidence = Number(parsed.confidence);

    return {
      verdict: parsed.verdict,
      confidence: Number.isFinite(confidence)
        ? Math.max(0, Math.min(100, confidence))
        : 0,
      risk: ['LOW', 'MEDIUM', 'HIGH'].includes(parsed.risk)
        ? parsed.risk
        : 'HIGH',
      summary: String(parsed.summary ?? ''),
      bullishReasons: Array.isArray(parsed.bullishReasons)
        ? parsed.bullishReasons.map(String).slice(0, 5)
        : [],
      bearishReasons: Array.isArray(parsed.bearishReasons)
        ? parsed.bearishReasons.map(String).slice(0, 5)
        : [],
      timeframeAnalysis: {
        weekly: String(parsed.timeframeAnalysis?.weekly ?? ''),
        daily: String(parsed.timeframeAnalysis?.daily ?? ''),
        fourHour: String(parsed.timeframeAnalysis?.fourHour ?? ''),
        oneHour: String(parsed.timeframeAnalysis?.oneHour ?? ''),
      },
      entryConditions: Array.isArray(parsed.entryConditions)
        ? parsed.entryConditions.map(String).slice(0, 5)
        : [],
      stopLoss: String(parsed.stopLoss ?? '제시하지 않음'),
      takeProfit: String(parsed.takeProfit ?? '제시하지 않음'),
      invalidation: String(parsed.invalidation ?? ''),
      alternativeScenario: String(
        parsed.alternativeScenario ?? '',
      ),
    };
  } catch {
    return null;
  }
}

export async function POST(request: NextRequest) {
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

    if (contentLength > MAX_REQUEST_SIZE) {
      return jsonResponse(
        waitResult('전달된 시장 데이터의 크기가 너무 큽니다.'),
        413,
      );
    }

    const body = await request.json();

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
          '주요 시간봉 데이터가 부족합니다. 시장 데이터를 새로고침해 주세요.',
        ),
        400,
      );
    }

    const updatedAt = Date.parse(String(market.updatedAt ?? ''));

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
분석 대상은 BTC-USDT-SWAP이며, 전달된 시장 데이터만 사용한다.

반드시 지켜야 할 규칙:
1. 데이터에 없는 가격, 지표, 거래량, 지지선, 저항선을 절대 만들어내지 않는다.
2. 주봉, 일봉, 4시간봉, 1시간봉의 방향과 서로의 일치 여부를 확인한다.
3. 파생상품 데이터가 있다면 펀딩비, 미결제약정, 롱숏 비율을 참고하되 단독 근거로 판단하지 않는다.
4. 데이터가 부족하거나 서로 충돌하면 verdict는 WAIT로 한다.
5. 확실한 근거가 부족하면 LONG 또는 SHORT를 억지로 선택하지 않는다.
6. 진입 조건은 확인해야 할 조건으로 제시하고 즉시 매수·매도를 지시하지 않는다.
7. 손절과 익절 가격을 데이터로 계산할 수 없으면 "제시하지 않음"이라고 쓴다.
8. 수익을 보장하거나 확정적으로 표현하지 않는다.
9. 결과는 반드시 한국어로 작성한다.
10. 실제 주문을 실행하거나 주문 API를 호출하지 않는다.

반드시 아래 JSON 형식만 반환한다.
{
  "verdict": "LONG 또는 SHORT 또는 WAIT",
  "confidence": 0,
  "risk": "LOW 또는 MEDIUM 또는 HIGH",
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
  "stopLoss": "손절 후보 또는 제시하지 않음",
  "takeProfit": "익절 후보 또는 제시하지 않음",
  "invalidation": "분석 무효화 조건",
  "alternativeScenario": "반대 시나리오"
}

confidence는 0부터 100 사이의 정수로 작성한다.
`;

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS,
    );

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
          body: JSON.stringify({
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
              temperature: 0.1,
              responseMimeType: 'application/json',
              maxOutputTokens: 3000,
            },
          }),
          signal: controller.signal,
        },
      );
    } finally {
      clearTimeout(timeout);
    }

    if (!geminiResponse.ok) {
      const errorBody = await geminiResponse.text();

      console.error(
        'Gemini API error:',
        geminiResponse.status,
        errorBody.slice(0, 1000),
      );

      return jsonResponse(
        waitResult(
          geminiResponse.status === 429
            ? 'Gemini 무료 사용량 한도에 도달했거나 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.'
            : 'Gemini 분석 서버에서 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.',
        ),
        502,
      );
    }

    const geminiData = await geminiResponse.json();

    const generatedText =
      geminiData.candidates?.[0]?.content?.parts
        ?.map((part: { text?: string }) => part.text ?? '')
        .join('') ?? '';

    if (!generatedText) {
      return jsonResponse(
        waitResult('AI가 분석 결과를 반환하지 않았습니다.'),
        502,
      );
    }

    const result = parseGeminiResult(generatedText);

    if (!result) {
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
      error instanceof Error &&
      error.name === 'AbortError'
    ) {
      return jsonResponse(
        waitResult('AI 분석 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.'),
        504,
      );
    }

    return jsonResponse(
      waitResult('분석 중 서버 오류가 발생했습니다.'),
      500,
    );
  }
}
