
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import {
  validateStrategySpec,
  type StrategyBacktestConfig,
} from '../../../../lib/strategy-spec';
import {
  parseStrategyCandleRow,
  type StrategyCandleSnapshot,
} from '../../../../lib/strategy-market-data';
import { runStrategyBacktest } from '../../../../lib/strategy-backtest-engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BATCH_SIZE = 5000;
const MAX_CANDLES = 100000;

interface BacktestRequest {
  strategy: unknown;
  config?: Partial<StrategyBacktestConfig>;
}

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isAllowedKeys(
  value: Record<string, unknown>,
  allowed: string[],
): boolean {
  return Object.keys(value).every((key) =>
    allowed.includes(key),
  );
}

export async function POST(request: NextRequest) {
  try {
    // 1. 요청 JSON 검증
    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        {
          success: false,
          message: '요청 본문이 올바른 JSON 형식이 아닙니다.',
        },
        { status: 400 },
      );
    }

    if (!isRecord(body)) {
      return NextResponse.json(
        {
          success: false,
          message: '요청 데이터는 JSON 객체여야 합니다.',
        },
        { status: 400 },
      );
    }

    if (!isAllowedKeys(body, ['strategy', 'config'])) {
      return NextResponse.json(
        {
          success: false,
          message: '허용되지 않은 요청 속성이 있습니다.',
        },
        { status: 400 },
      );
    }

    // 2. 전략 DSL 검증
    const strategyValidation =
      validateStrategySpec(body.strategy);

    if (!strategyValidation.valid || !strategyValidation.strategy) {
      return NextResponse.json(
        {
          success: false,
          message: '전략 규칙 검증에 실패했습니다.',
          errors: strategyValidation.errors,
        },
        { status: 400 },
      );
    }

    const strategy = strategyValidation.strategy;

    // 3. 백테스트 설정 검증
    const config: Partial<StrategyBacktestConfig> = {};

    if (body.config !== undefined) {
      if (
        !isRecord(body.config) ||
        !isAllowedKeys(body.config, [
          'initialCapital',
          'feeRatePct',
          'slippagePct',
        ])
      ) {
        return NextResponse.json(
          {
            success: false,
            message: '백테스트 설정 구조가 올바르지 않습니다.',
          },
          { status: 400 },
        );
      }

      for (const [key, value] of Object.entries(body.config)) {
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value)
        ) {
          return NextResponse.json(
            {
              success: false,
              message: `${key} 값은 유한한 숫자여야 합니다.`,
            },
            { status: 400 },
          );
        }
      }

      if (body.config.initialCapital !== undefined) {
        config.initialCapital = body.config.initialCapital as number;
      }

      if (body.config.feeRatePct !== undefined) {
        config.feeRatePct = body.config.feeRatePct as number;
      }

      if (body.config.slippagePct !== undefined) {
        config.slippagePct = body.config.slippagePct as number;
      }
    }

    // 4. 실제 DB 데이터 개수 확인
    const sql = getDatabase();

    const countResult = await sql`
      SELECT COUNT(*) AS total
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument
        AND c.timeframe = i.timeframe
        AND c.candle_time = i.candle_time
      WHERE c.instrument = ${strategy.instrument}
        AND c.timeframe = ${strategy.timeframe}
        AND c.confirmed = TRUE
    ` as Array<{ total: number | string }>;

    const totalRecords = Number(countResult[0]?.total ?? 0);

    if (
      !Number.isSafeInteger(totalRecords) ||
      totalRecords < 3
    ) {
      return NextResponse.json(
        {
          success: false,
          message: '백테스트에 필요한 확정 캔들 데이터가 부족합니다.',
          totalRecords,
        },
        { status: 422 },
      );
    }

    if (totalRecords > MAX_CANDLES) {
      return NextResponse.json(
        {
          success: false,
          message: '현재 백테스트 최대 처리 데이터 수를 초과했습니다.',
          totalRecords,
          maximumCandles: MAX_CANDLES,
        },
        { status: 413 },
      );
    }

    // 5. DB에서 실제 캔들 및 기술지표를 페이지 단위로 조회
    const candles: StrategyCandleSnapshot[] = [];

    let offset = 0;

    while (offset < totalRecords) {
      const rows = await sql`
        SELECT
          c.candle_time,
          c.open,
          c.high,
          c.low,
          c.close,
          c.volume,

          i.ema_20,
          i.ema_50,
          i.ema_200,
          i.rsi_14,
          i.macd,
          i.macd_signal,
          i.macd_histogram,
          i.atr_14,
          i.volume_sma_20,
          i.return_1,
          i.return_3,
          i.return_6,
          i.return_24

        FROM market_candles c

        INNER JOIN candle_indicators i
          ON c.instrument = i.instrument
          AND c.timeframe = i.timeframe
          AND c.candle_time = i.candle_time

        WHERE c.instrument = ${strategy.instrument}
          AND c.timeframe = ${strategy.timeframe}
          AND c.confirmed = TRUE

        ORDER BY c.candle_time ASC

        LIMIT ${BATCH_SIZE}
        OFFSET ${offset}
      ` as Array<Record<string, unknown>>;

      if (rows.length === 0) {
        break;
      }

      for (let i = 0; i < rows.length; i++) {
        const parsed = parseStrategyCandleRow(rows[i]);

        if (!parsed) {
          return NextResponse.json(
            {
              success: false,
              message: 'DB 캔들 데이터 변환에 실패했습니다.',
              failedIndex: offset + i,
            },
            { status: 422 },
          );
        }

        candles.push(parsed);
      }

      offset += rows.length;

      if (rows.length < BATCH_SIZE) {
        break;
      }
    }

    // 6. 실제 데이터 개수 및 무결성 확인
    if (candles.length !== totalRecords) {
      return NextResponse.json(
        {
          success: false,
          message: '조회된 데이터 수가 DB 전체 데이터 수와 일치하지 않습니다.',
          expected: totalRecords,
          received: candles.length,
        },
        { status: 422 },
      );
    }

    // 7. 실제 백테스트 실행
    const result = runStrategyBacktest(
      strategy,
      candles,
      config,
    );

    if (!result.success) {
      return NextResponse.json(
        {
          success: false,
          message: '백테스트 실행에 실패했습니다.',
          errors: result.errors,
          dataInfo: {
            instrument: strategy.instrument,
            timeframe: strategy.timeframe,
            totalCandles: candles.length,
          },
        },
        { status: 422 },
      );
    }

    // 8. 결과 반환
    return NextResponse.json({
      success: true,

      message: '실제 DB 시장 데이터를 이용한 백테스트가 완료되었습니다.',

      strategyInfo: {
        name: strategy.name,
        strategyType: strategy.strategyType,
        instrument: strategy.instrument,
        timeframe: strategy.timeframe,
        direction: strategy.direction,
      },

      dataInfo: {
        source: 'DATABASE',
        instrument: strategy.instrument,
        timeframe: strategy.timeframe,
        totalCandles: candles.length,
        firstCandleTime: candles[0].candleTime,
        lastCandleTime: candles[candles.length - 1].candleTime,
      },

      backtestConfig: {
        initialCapital: config.initialCapital ?? 10000,
        feeRatePct: config.feeRatePct ?? 0.05,
        slippagePct: config.slippagePct ?? 0.02,
      },

      result,

      warning: [
        '과거 데이터 백테스트 결과는 미래 수익을 보장하지 않습니다.',
        '현재 엔진에는 펀딩비, 거래소 최소 주문 수량, 강제청산 및 유동성 모델이 반영되지 않았습니다.',
        '실거래 전에 별도의 검증 및 모의투자가 필요합니다.',
      ],
    });
  } catch (error) {
    console.error(
      'Real data strategy backtest failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );

    return NextResponse.json(
      {
        success: false,
        message: '실제 데이터 백테스트 중 서버 오류가 발생했습니다.',
        error:
          error instanceof Error
            ? error.message
            : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
