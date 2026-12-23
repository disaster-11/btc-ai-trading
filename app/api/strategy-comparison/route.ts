import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../lib/db';
import {
  runDoubleEngulfingComparison,
  runNormalShortSl150Backtest,
  runNormalShortFixedStopBacktest,
  type OhlcvCandle,
} from '../../../lib/double-engulfing-backtest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const INSTRUMENT = 'BTC-USDT';
const TIMEFRAME = '1H';
const BATCH_SIZE = 5000;
const MAX_CANDLES = 100000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function GET() {
  try {
    const sql = getDatabase();
    const countRows = await sql`
      SELECT COUNT(*)::text AS total,
             MIN(candle_time)::text AS oldest,
             MAX(candle_time)::text AS newest
      FROM market_candles
      WHERE instrument = ${INSTRUMENT}
        AND timeframe = ${TIMEFRAME}
        AND confirmed = TRUE
    ` as Array<{ total: string; oldest: string | null; newest: string | null }>;

    const total = Number(countRows[0]?.total ?? 0);
    if (!Number.isSafeInteger(total) || total < 100) {
      return NextResponse.json({
        success: false,
        message: '백테스트 데이터가 부족합니다. 과거 데이터 수집 메뉴에서 BTC 1시간봉을 먼저 수집해 주세요.',
        candleCount: total,
      }, { status: 422 });
    }
    if (total > MAX_CANDLES) {
      return NextResponse.json({
        success: false,
        message: '저장된 캔들 수가 현재 처리 한도보다 많습니다.',
        candleCount: total,
        maximumCandles: MAX_CANDLES,
      }, { status: 413 });
    }

    const candles: OhlcvCandle[] = [];
    for (let offset = 0; offset < total; offset += BATCH_SIZE) {
      const rows = await sql`
        SELECT candle_time, open, high, low, close, volume
        FROM market_candles
        WHERE instrument = ${INSTRUMENT}
          AND timeframe = ${TIMEFRAME}
          AND confirmed = TRUE
        ORDER BY candle_time ASC
        LIMIT ${BATCH_SIZE}
        OFFSET ${offset}
      ` as Array<Record<string, unknown>>;

      for (const row of rows) {
        if (!isRecord(row)) {
          throw new Error('캔들 데이터 형식이 올바르지 않습니다.');
        }
        const time = toNumber(row.candle_time);
        const open = toNumber(row.open);
        const high = toNumber(row.high);
        const low = toNumber(row.low);
        const close = toNumber(row.close);
        const volume = toNumber(row.volume);
        if (
          time === null || open === null || high === null ||
          low === null || close === null || volume === null ||
          time <= 0 || open <= 0 || high <= 0 || low <= 0 ||
          close <= 0 || volume < 0 || high < low ||
          high < open || high < close || low > open || low > close
        ) {
          throw new Error('비정상적인 OHLCV 캔들이 포함되어 있습니다.');
        }
        candles.push({ time, open, high, low, close, volume });
      }
      if (rows.length < BATCH_SIZE) break;
    }

    if (candles.length !== total) {
      throw new Error(`DB 캔들 수 불일치: 예상 ${total}, 조회 ${candles.length}`);
    }

    const initialCapital = 10000;
    const feeRatePct = 0.05;
    const comparison = runDoubleEngulfingComparison(candles, {
      initialCapital,
      feeRatePct,
    });
    // 비용 민감도: 같은 전략을 편도 수수료 0.075%, 0.10%로 다시 실행한다.
    const v4NormalShortSl150Fee075 = runNormalShortSl150Backtest(candles, {
      initialCapital,
      feeRatePct: 0.075,
    });
    const v4NormalShortSl150Fee100 = runNormalShortSl150Backtest(candles, {
      initialCapital,
      feeRatePct: 0.10,
    });
    // Slippage sensitivity: adverse fills on both entry and exit.
    const v4NormalShortSl150Slip002 = runNormalShortSl150Backtest(candles, {
      initialCapital,
      feeRatePct,
      slippagePct: 0.02,
    });
    const v4NormalShortSl150Slip005 = runNormalShortSl150Backtest(candles, {
      initialCapital,
      feeRatePct,
      slippagePct: 0.05,
    });

    // Fixed-stop width sensitivity: same normal-short signals, only stop distance changes.
    const v4NormalShortSl125 = runNormalShortFixedStopBacktest(candles, 1.25, { initialCapital, feeRatePct });
    const v4NormalShortSl175 = runNormalShortFixedStopBacktest(candles, 1.75, { initialCapital, feeRatePct });
    const v4NormalShortSl200 = runNormalShortFixedStopBacktest(candles, 2.0, { initialCapital, feeRatePct });

    // Combined execution-cost stress: fee and adverse slippage are increased together.
    const v4NormalShortSl150CostModerate = runNormalShortSl150Backtest(candles, {
      initialCapital, feeRatePct: 0.075, slippagePct: 0.02,
    });
    const v4NormalShortSl150CostConservative = runNormalShortSl150Backtest(candles, {
      initialCapital, feeRatePct: 0.10, slippagePct: 0.05,
    });

    return NextResponse.json({
      success: true,
      instrument: INSTRUMENT,
      timeframe: TIMEFRAME,
      data: {
        source: 'OKX history-candles → Neon market_candles',
        candleCount: candles.length,
        startTime: candles[0].time,
        endTime: candles[candles.length - 1].time,
        oldestAvailableInDatabase: countRows[0]?.oldest ?? null,
        newestAvailableInDatabase: countRows[0]?.newest ?? null,
      },
      assumptions: {
        initialCapital,
        feeRatePct,
        slippagePct: '0% baseline; separate sensitivity runs at 0.02% and 0.05% adverse per-side fills',
        positionSizing: '각 거래에서 당시 자본의 100%를 현물 기준으로 사용, 1배',
        timeframe: '두 전략 모두 동일한 BTC-USDT 1시간봉으로 평가',
        entry: '확정 신호 봉 종가 진입',
        sameCandleExit: '진입 신호가 발생한 봉의 고가·저가로 청산하지 않음',
        ambiguousBars: '같은 봉에서 손절과 익절이 모두 충족되면 보수적으로 손절 우선',
      },
      results: { ...comparison, v4NormalShortSl150Fee075, v4NormalShortSl150Fee100, v4NormalShortSl150Slip002, v4NormalShortSl150Slip005, v4NormalShortSl125, v4NormalShortSl175, v4NormalShortSl200, v4NormalShortSl150CostModerate, v4NormalShortSl150CostConservative },
      notes: [
        'V7은 제공된 Pine 전략의 롱 전용, HL 필터, 24시간 OB 만료, 1% 강제 손절 및 OB 하단 종가 이탈을 구현했습니다.',
        'V4는 제공된 Pine 지표의 중간 캔들 몸통 필터, 24시간 OB 만료, 롱·숏 진입, HL 상승추세 중 숏 제한, S급 1% / 일반 0.85% 목표 및 종가 손절을 구현했습니다.',
        '기존 V4는 원본 조건 그대로 유지했습니다. 별도 비교용 V4 + 1% / 2% 강제손절은 진입가 대비 롱 -1% / -2%, 숏 +1% / +2% 가격을 봉의 저가·고가가 터치하면 청산하며, 갭으로 손절가를 넘어 시작한 경우 시가 체결로 계산합니다.',
        'V4 지표는 진입 신호 봉의 고가·저가로 즉시 청산할 수 있는 코드 구조지만, 진입 전 가격 움직임을 청산으로 오인하지 않도록 신호 봉 청산은 제외했습니다.',
        'V4 + 1% 및 2% 강제손절은 기존 V4의 박스 경계 종가 손절과 익절 조건을 유지하면서, 진입가 기준 고정 손절을 각각 추가한 별도 실험군입니다. 롱은 진입가 -1% / -2%, 숏은 진입가 +1% / +2%를 손절 기준으로 사용합니다. 같은 봉에서 손절과 목표가가 모두 닿으면 보수적으로 손절 우선입니다.',
        '슬리피지 민감도는 진입·청산 양쪽에서 각각 불리한 방향으로 적용합니다. 0.02% 및 0.05%는 편도 가정이며, 목표가 청산에도 보수적으로 동일한 슬리피지를 적용합니다.',
        '봉 내부 최대 낙폭은 직전 종가 기준 최고 자산 대비 보유 중인 포지션의 해당 봉 불리한 극값(롱 저가, 숏 고가)을 사용합니다. 봉 내부 가격 순서는 OHLC만으로 알 수 없어 봉 내부 유리한 극값으로 최고 자산을 갱신하지 않는 보수적 근사입니다.',
        '원본 TradingView Pine과 100% 동일한 브로커 체결 시뮬레이션은 아니며, 비교 가정이 적용된 독립 백테스트입니다.',
        '시장 국면은 진입 시점의 1시간봉 SMA20과 5봉 전 SMA20을 비교해 분류합니다. 종가가 SMA20 위이고 SMA20이 상승하면 상승장, 종가가 SMA20 아래이고 SMA20이 하락하면 하락장, 나머지는 횡보·전환으로 분류하며 미래 봉은 사용하지 않습니다.',
        '추가 실험군은 기존 V4 신호를 유지하고 진입 직전 장세 필터만 추가합니다: 양방향 추세 필터는 상승장에서 롱·하락장에서 숏, 하락장 숏 전용은 하락장 일반 숏만, 상승장 롱 전용은 상승장 롱만 진입합니다. 필터에 걸린 신호는 재진입하지 않습니다.',
        '이번 숏 세분화 실험은 기존 V4 신호 생성 규칙을 유지한 별도 시뮬레이션입니다: 일반 숏 전체 장세, 하락장 일반 숏, 횡보·전환장 일반 숏, 하락+횡보 일반 숏, 하락장 S급 숏을 각각 비교합니다. 일반 숏은 S급 거래를 제외하며, S급 숏은 S급 거래만 포함합니다. 각 실험군은 별도로 포지션을 운용하므로 진입·청산 흐름과 복리 자본은 원본 V4 거래 목록을 단순 필터링한 결과와 다를 수 있습니다.',
      ],
    });
  } catch (error) {
    console.error('V7/V4 strategy comparison failed:', error);
    return NextResponse.json({
      success: false,
      message: error instanceof Error ? error.message : '전략 비교 백테스트에 실패했습니다.',
    }, { status: 500 });
  }
}
