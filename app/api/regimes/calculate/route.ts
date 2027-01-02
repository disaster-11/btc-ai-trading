import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { REGIME_CLASSIFIER_VERSION } from '../../../../lib/regime-classifier-version';
import { isResearchAuthorized } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

type Timeframe = '1H' | '4H' | '1D';

interface CandleRow {
  candle_time: number | string;
  close: number | string;
  ema_20: number | string | null;
  ema_50: number | string | null;
  ema_200: number | string | null;
  rsi_14: number | string | null;
  atr_14: number | string | null;
}

interface RegimeRecord {
  instrument: string;
  timeframe: Timeframe;
  candle_time: number;
  trend_regime: 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
  volatility_regime: 'NORMAL' | 'HIGH';
  confidence: number;
  reasons: string[];
}

function toNumber(value: number | string | null): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const result = Number(value);

  return Number.isFinite(result) ? result : null;
}

function classifyRegimes(
  rows: CandleRow[],
  timeframe: Timeframe
): RegimeRecord[] {
  const records: RegimeRecord[] = [];
  const atrPercentages: Array<number | null> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];

    const close = toNumber(row.close);
    const ema20 = toNumber(row.ema_20);
    const ema50 = toNumber(row.ema_50);
    const ema200 = toNumber(row.ema_200);
    const rsi = toNumber(row.rsi_14);
    const atr = toNumber(row.atr_14);

    const candleTime = Number(row.candle_time);

    const atrPct =
      close !== null && close > 0 && atr !== null
        ? (atr / close) * 100
        : null;

    atrPercentages.push(atrPct);

    const reasons: string[] = [];

    let upScore = 0;
    let downScore = 0;

    // 1. EMA 정렬 상태
    if (
      ema20 !== null &&
      ema50 !== null &&
      ema200 !== null
    ) {
      if (ema20 > ema50 && ema50 > ema200) {
        upScore++;
        reasons.push('EMA20 > EMA50 > EMA200 상승 정렬');
      } else if (ema20 < ema50 && ema50 < ema200) {
        downScore++;
        reasons.push('EMA20 < EMA50 < EMA200 하락 정렬');
      }
    }

    // 2. 종가와 EMA200 비교
    if (close !== null && ema200 !== null) {
      if (close > ema200) {
        upScore++;
        reasons.push('종가가 EMA200 위에 위치');
      } else if (close < ema200) {
        downScore++;
        reasons.push('종가가 EMA200 아래에 위치');
      }
    }

    // 3. EMA20 기울기
    if (ema20 !== null && i >= 5) {
      const previousEma20 = toNumber(rows[i - 5].ema_20);

      if (
        previousEma20 !== null &&
        previousEma20 > 0
      ) {
        const slope =
          ((ema20 - previousEma20) / previousEma20) * 100;

        if (slope > 0.05) {
          upScore++;
          reasons.push('EMA20 상승 기울기');
        } else if (slope < -0.05) {
          downScore++;
          reasons.push('EMA20 하락 기울기');
        }
      }
    }

    // 4. RSI 방향성 확인
    if (rsi !== null) {
      if (rsi > 50) {
        upScore++;
        reasons.push('RSI가 50 초과');
      } else if (rsi < 50) {
        downScore++;
        reasons.push('RSI가 50 미만');
      }
    }

    // 5. 추세 국면 판별
    let trendRegime: RegimeRecord['trend_regime'];

    if (upScore >= 3 && upScore > downScore) {
      trendRegime = 'UPTREND';
    } else if (downScore >= 3 && downScore > upScore) {
      trendRegime = 'DOWNTREND';
    } else {
      trendRegime = 'SIDEWAYS';
      reasons.push('추세 조건이 충분히 일치하지 않음');
    }

    const trendConfidence =
      (Math.max(upScore, downScore) / 4) * 100;

    // 6. 변동성 국면 판별
    // 현재 봉은 제외하고 직전 100개 ATR 비율의 75백분위수를 계산한다.
    // 평균 대비 1.5배 기준은 HIGH 라벨을 지나치게 희소하게 만들 수 있어
    // rolling percentile 기준으로 바꾸되 미래 데이터는 절대 참조하지 않는다.
    let volatilityRegime: RegimeRecord['volatility_regime'] =
      'NORMAL';

    if (atrPct !== null && i >= 100) {
      const previousAtrValues = atrPercentages
        .slice(i - 100, i)
        .filter((value): value is number => value !== null)
        .sort((a, b) => a - b);

      if (previousAtrValues.length >= 80) {
        const percentileIndex = Math.min(
          previousAtrValues.length - 1,
          Math.ceil(previousAtrValues.length * 0.75) - 1,
        );
        const highVolatilityThreshold = previousAtrValues[percentileIndex];

        if (atrPct >= highVolatilityThreshold) {
          volatilityRegime = 'HIGH';
          reasons.push(
            'ATR 비율이 직전 100개 봉의 75백분위수 이상'
          );
        } else {
          reasons.push('ATR 비율이 직전 100개 봉의 75백분위수 미만');
        }
      } else {
        reasons.push('변동성 비교 데이터 부족');
      }
    } else {
      reasons.push('ATR 데이터 또는 과거 비교 데이터 부족');
    }

    reasons.push(`classifier-version:${REGIME_CLASSIFIER_VERSION}`);

    records.push({
      instrument: 'BTC-USDT',
      timeframe,
      candle_time: candleTime,
      trend_regime: trendRegime,
      volatility_regime: volatilityRegime,
      confidence: Math.min(
        100,
        Math.max(0, Number(trendConfidence.toFixed(2)))
      ),
      reasons,
    });
  }

  return records;
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const secret = String(body.secret ?? '');
    const timeframe = body.timeframe as Timeframe;

    const requestedStartIndex = Number(body.startIndex ?? 0);
    const recentCount = body.recentCount === undefined ? null : Number(body.recentCount);
    const batchSize = Number(body.batchSize ?? 1000);

    const expectedSecret = process.env.HISTORY_IMPORT_SECRET;

    if (!isResearchAuthorized(request) && (!expectedSecret || secret !== expectedSecret)) {
      return NextResponse.json(
        {
          success: false,
          message: '인증에 실패했습니다.',
        },
        { status: 401 }
      );
    }

    if (!['1H', '4H', '1D'].includes(timeframe)) {
      return NextResponse.json(
        {
          success: false,
          message: '지원하지 않는 시간봉입니다.',
        },
        { status: 400 }
      );
    }

    if (
      !Number.isInteger(requestedStartIndex) ||
      requestedStartIndex < 0 ||
      (recentCount !== null && (!Number.isInteger(recentCount) || recentCount < 1 || recentCount > 5000)) ||
      !Number.isInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > 5000
    ) {
      return NextResponse.json(
        {
          success: false,
          message: '요청한 데이터 범위가 올바르지 않습니다.',
        },
        { status: 400 }
      );
    }

    const sql = getDatabase();

    // 확정 캔들과 지표가 모두 존재하는 데이터만 계산 대상으로 삼는다.
    // 전체 이력을 매 배치마다 메모리에 올리지 않고, 대상 배치 + 과거 100개만 조회한다.
    const countRows = (await sql`
      SELECT COUNT(*)::int AS total
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time
      WHERE c.instrument = 'BTC-USDT'
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
    `) as Array<{ total: number | string }>;

    const totalRecords = Number(countRows[0]?.total ?? 0);
    if (totalRecords === 0) {
      return NextResponse.json(
        { success: false, message: '계산할 확정 캔들 및 지표 데이터가 없습니다.' },
        { status: 404 }
      );
    }

    const startIndex = recentCount === null
      ? requestedStartIndex
      : Math.max(0, totalRecords - recentCount);

    if (startIndex > totalRecords) {
      return NextResponse.json(
        { success: false, message: '시작 위치가 전체 데이터 범위를 벗어났습니다.' },
        { status: 400 }
      );
    }

    const contextStartIndex = Math.max(0, startIndex - 100);
    const contextRowCount = startIndex - contextStartIndex;
    const rows = (await sql`
      SELECT
        c.candle_time,
        c.close,
        i.ema_20,
        i.ema_50,
        i.ema_200,
        i.rsi_14,
        i.atr_14
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time
      WHERE c.instrument = 'BTC-USDT'
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
      ORDER BY c.candle_time ASC
      LIMIT ${batchSize + contextRowCount}
      OFFSET ${contextStartIndex}
    `) as CandleRow[];

    const batchRecords = classifyRegimes(rows, timeframe);
    const selectedRecords = batchRecords.slice(contextRowCount);

    if (selectedRecords.length === 0) {
      return NextResponse.json({
        success: true,
        message: '모든 데이터 계산이 완료되었습니다.',
        timeframe,
        totalRecords: allRecords.length,
        startIndex,
        processed: 0,
        inserted: 0,
        completed: true,
      });
    }

    // DB 저장
    const jsonData = JSON.stringify(selectedRecords);

    const result = await sql`
      INSERT INTO market_regimes (
        instrument,
        timeframe,
        candle_time,
        trend_regime,
        volatility_regime,
        confidence,
        reasons
      )
      SELECT
        x.instrument,
        x.timeframe,
        x.candle_time,
        x.trend_regime,
        x.volatility_regime,
        x.confidence,
        x.reasons
      FROM jsonb_to_recordset(${jsonData}::jsonb) AS x(
        instrument VARCHAR(30),
        timeframe VARCHAR(10),
        candle_time BIGINT,
        trend_regime VARCHAR(20),
        volatility_regime VARCHAR(20),
        confidence NUMERIC(5, 2),
        reasons JSONB
      )
      ON CONFLICT (instrument, timeframe, candle_time)
      DO UPDATE SET
        trend_regime = EXCLUDED.trend_regime,
        volatility_regime = EXCLUDED.volatility_regime,
        confidence = EXCLUDED.confidence,
        reasons = EXCLUDED.reasons,
        calculated_at = NOW()
      RETURNING candle_time
    `;

    const processed = selectedRecords.length;
    const nextIndex = startIndex + processed;

    return NextResponse.json({
      success: true,
      message: '시장 국면 계산 및 저장이 완료되었습니다.',
      instrument: 'BTC-USDT',
      timeframe,
      totalRecords: allRecords.length,
      startIndex,
      processed,
      inserted: result.length,
      nextIndex,
      completed: nextIndex >= allRecords.length,
      summary: {
        uptrend: selectedRecords.filter(
          (r) => r.trend_regime === 'UPTREND'
        ).length,
        downtrend: selectedRecords.filter(
          (r) => r.trend_regime === 'DOWNTREND'
        ).length,
        sideways: selectedRecords.filter(
          (r) => r.trend_regime === 'SIDEWAYS'
        ).length,
        highVolatility: selectedRecords.filter(
          (r) => r.volatility_regime === 'HIGH'
        ).length,
        normalVolatility: selectedRecords.filter(
          (r) => r.volatility_regime === 'NORMAL'
        ).length,
      },
    });
  } catch (error) {
    console.error(
      'Market regime calculation failed:',
      error instanceof Error ? error.message : 'Unknown error'
    );

    return NextResponse.json(
      {
        success: false,
        message: '시장 국면 계산 중 오류가 발생했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
