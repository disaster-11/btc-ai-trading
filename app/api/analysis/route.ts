
import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  buildMarketSignaturePayload,
  type MarketIntegrityPayload,
} from '../../../lib/market-integrity';

export const dynamic = 'force-dynamic';

const MAX_DATA_AGE_MS = 20 * 60 * 1000;
const SIGNATURE_TTL_MS = 15 * 60 * 1000;
const OPENAI_TIMEOUT_MS = 20000;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function waitResponse(reason: string) {
  return {
    verdict: 'WAIT',
    confidenceNote: '데이터가 충분하지 않아 방향을 판단하지 않습니다.',
    riskLevel: 'HIGH',
    summary: reason,
    bullishReasons: [],
    bearishReasons: [],
    timeframeSummary: [],
    keyLevels: {
      supports: [],
      resistances: [],
    },
    longScenario: {
      entry: null,
      stopLoss: null,
      takeProfits: [],
      invalidation: '데이터 부족',
    },
    shortScenario: {
      entry: null,
      stopLoss: null,
      takeProfits: [],
      invalidation: '데이터 부족',
    },
    risks: [reason],
    oppositeScenario: '추가 데이터 확인이 필요합니다.',
    meta: {
      generatedAt: new Date().toISOString(),
      model: null,
      status: 'wait',
    },
  };
}

function verifySignature(
  market: JsonObject,
  integrity: MarketIntegrityPayload,
  secret: string,
): boolean {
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
    expiresAt - issuedAt > SIGNATURE_TTL_MS ||
    now - issuedAt > SIGNATURE_TTL_MS + 60_000
  ) {
    return false;
  }

  const marketWithoutIntegrity = { ...market };
  delete marketWithoutIntegrity.integrity;

  const payload = buildMarketSignaturePayload(
    marketWithoutIntegrity,
    integrity.issuedAt,
    integrity.expiresAt,
  );

  const expected = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  const expectedBuffer = Buffer.from(expected, 'hex');
  const receivedBuffer = Buffer.from(integrity.signature, 'hex');

  return (
    expectedBuffer.length === receivedBuffer.length &&
    expectedBuffer.length > 0 &&
    crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
  );
}

function hasRequiredMarketData(market: JsonObject): boolean {
  const price = Number(market.price);
  const updatedAt = Date.parse(String(market.updatedAt ?? ''));

  if (!Number.isFinite(price) || price <= 0) return false;
  if (!Number.isFinite(updatedAt)) return false;
  if (Date.now() - updatedAt > MAX_DATA_AGE_MS) return false;
  if (updatedAt > Date.now() + 60_000) return false;

  const candles = market.candles;

  if (!isObject(candles)) return false;

  for (const timeframe of ['1d', '4h', '1h']) {
    const candle = candles[timeframe];

    if (!isObject(candle)) return false;

    const close = Number(candle.close);

    if (!Number.isFinite(close) || close <= 0) return false;
  }

  return true;
}

export async function POST(request: NextRequest) {
  try {
    const secret = process.env.MARKET_SIGNING_SECRET;
    const apiKey = process.env.OPENAI_API_KEY;
    const model =
      process.env.OPENAI_ANALYSIS_MODEL || 'gpt-4o-mini';

    if (!secret || secret.length < 32) {
      return NextResponse.json(
        { error: '시장 데이터 검증용 환경변수가 설정되지 않았습니다.' },
        { status: 500 },
      );
    }

    if (!apiKey) {
      return NextResponse.json(
        { error: 'OPENAI_API_KEY 환경변수가 설정되지 않았습니다.' },
        { status: 500 },
      );
    }

    const body: unknown = await request.json();

    if (!isObject(body) || !isObject(body.market)) {
      return NextResponse.json(
        { error: '시장 데이터 형식이 올바르지 않습니다.' },
        { status: 400 },
      );
    }

    const market = body.market;
    const integrity = (
      isObject(body.integrity) ? body.integrity : market.integrity
    ) as MarketIntegrityPayload;

    if (
      !integrity ||
      !verifySignature(market, integrity, secret)
    ) {
      return NextResponse.json(
        { error: '시장 데이터 서명을 확인할 수 없습니다. 새로고침 후 다시 시도해 주세요.' },
        { status: 401 },
      );
    }

    if (!hasRequiredMarketData(market)) {
      return NextResponse.json(
        waitResponse('시장 데이터가 오래되었거나 필수 시간봉 데이터가 부족합니다.'),
      );
    }

    const marketForAnalysis = { ...market };
    delete marketForAnalysis.integrity;

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      OPENAI_TIMEOUT_MS,
    );

    let openaiResponse: Response;

    try {
      openaiResponse = await fetch(
        'https://api.openai.com/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            temperature: 0.1,
            response_format: {
              type: 'json_object',
            },
            messages: [
              {
                role: 'system',
                content: `
너는 BTC-USDT 시장 데이터 분석 보조 AI다.

반드시 제공된 데이터만 근거로 분석하라.
존재하지 않는 가격, 지표, 거래량, 뉴스 또는 데이터를 만들어내지 마라.
데이터가 부족하거나 시간봉 간 방향이 충돌하면 verdict는 WAIT로 하라.

주봉, 일봉, 4시간봉, 1시간봉을 종합적으로 검토하라.
RSI, EMA, 지지선, 저항선, 거래량, 펀딩비,
미결제약정, 롱숏 비율을 활용하라.

LONG 또는 SHORT 판단은 명확한 근거가 있을 때만 하라.
확신이 부족하면 WAIT를 선택하라.

진입가, 손절가, 익절가는 제공된 실제 가격과
기술적 기준을 바탕으로 보수적으로 제시하라.
근거가 부족하면 해당 가격은 null로 반환하라.
가격을 임의로 만들지 마라.

confidenceNote는 통계적 승률이 아니라 판단의 불확실성을 설명하라.
실제 주문을 실행하거나 매매를 확정하는 표현은 사용하지 마라.

반드시 JSON 객체만 반환하라.
다음 필드를 모두 포함하라.

{
  "verdict": "LONG | SHORT | WAIT",
  "confidenceNote": "판단의 불확실성 설명",
  "riskLevel": "LOW | MEDIUM | HIGH",
  "summary": "전체 시장 요약",
  "bullishReasons": ["상승 근거"],
  "bearishReasons": ["하락 근거"],
  "timeframeSummary": ["시간봉별 분석"],
  "keyLevels": {
    "supports": [숫자],
    "resistances": [숫자]
  },
  "longScenario": {
    "entry": 숫자 또는 null,
    "stopLoss": 숫자 또는 null,
    "takeProfits": [숫자],
    "invalidation": "무효화 조건"
  },
  "shortScenario": {
    "entry": 숫자 또는 null,
    "stopLoss": 숫자 또는 null,
    "takeProfits": [숫자],
    "invalidation": "무효화 조건"
  },
  "risks": ["주요 위험"],
  "oppositeScenario": "반대 방향 시나리오"
}
                `.trim(),
              },
              {
                role: 'user',
                content:
                  '다음은 검증된 OKX BTC 시장 데이터다. 이 데이터만 분석하라.\n' +
                  JSON.stringify(marketForAnalysis),
              },
            ],
          }),
          signal: controller.signal,
          cache: 'no-store',
        },
      );
    } finally {
      clearTimeout(timeout);
    }

    if (!openaiResponse.ok) {
      const errorText = await openaiResponse.text();

      console.error(
        'OpenAI API error:',
        openaiResponse.status,
        errorText.slice(0, 1000),
      );

      return NextResponse.json(
        { error: 'AI 분석 요청에 실패했습니다. 잠시 후 다시 시도해 주세요.' },
        { status: 502 },
      );
    }

    const result: unknown = await openaiResponse.json();

    if (!isObject(result) || !Array.isArray(result.choices)) {
      return NextResponse.json(
        { error: 'AI 응답 형식이 올바르지 않습니다.' },
        { status: 502 },
      );
    }

    const firstChoice = result.choices[0];

    if (!isObject(firstChoice) || !isObject(firstChoice.message)) {
      return NextResponse.json(
        { error: 'AI 분석 결과를 확인할 수 없습니다.' },
        { status: 502 },
      );
    }

    const content = firstChoice.message.content;

    if (typeof content !== 'string') {
      return NextResponse.json(
        { error: 'AI 분석 내용이 비어 있습니다.' },
        { status: 502 },
      );
    }

    let analysis: unknown;

    try {
      analysis = JSON.parse(content);
    } catch {
      return NextResponse.json(
        { error: 'AI 분석 결과를 해석하지 못했습니다.' },
        { status: 502 },
      );
    }

    if (
      !isObject(analysis) ||
      !['LONG', 'SHORT', 'WAIT'].includes(String(analysis.verdict)) ||
      !['LOW', 'MEDIUM', 'HIGH'].includes(String(analysis.riskLevel))
    ) {
      return NextResponse.json(
        { error: 'AI 분석 결과의 필수 항목이 올바르지 않습니다.' },
        { status: 502 },
      );
    }

    return NextResponse.json({
      ...analysis,
      meta: {
        generatedAt: new Date().toISOString(),
        model,
        status: 'success',
      },
    });
  } catch (error) {
    console.error('Analysis API error:', error);

    if (error instanceof Error && error.name === 'AbortError') {
      return NextResponse.json(
        { error: 'AI 분석 시간이 초과되었습니다. 다시 시도해 주세요.' },
        { status: 504 },
      );
    }

    return NextResponse.json(
      { error: '분석 처리 중 오류가 발생했습니다.' },
      { status: 500 },
    );
  }
}
