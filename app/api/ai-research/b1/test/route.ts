import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../../lib/db';
import { validateStrategySpec, type StrategySpec } from '../../../../../lib/strategy-spec';
import { runStrategyBacktest } from '../../../../../lib/strategy-backtest-engine';
import { parseStrategyCandleRow, type StrategyCandleSnapshot } from '../../../../../lib/strategy-market-data';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const BATCH_SIZE = 5000;
const MAX_CANDLES = 100000;
const EXPECTED_CANDIDATE_NAME = 'EMA 골든크로스 & 거래량 확인 추세 추종 전략';
const BACKTEST_CONFIG = {
  initialCapital: 10000,
  feeRatePct: 0.05,
  slippagePct: 0.02,
  firstBarFailFastPct: 0.25,
};

type CandidateRow = {
  id: string | number;
  generation: number | string;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
};

function reconstructStrategy(candidate: CandidateRow, timeframe: string): unknown {
  return {
    specVersion: candidate.parameters.specVersion,
    name: candidate.strategy_name,
    description: candidate.parameters.description,
    instrument: 'BTC-USDT',
    timeframe,
    direction: candidate.parameters.direction,
    strategyType: candidate.strategy_type,
    hypothesis: candidate.hypothesis ?? '',
    entry: candidate.entry_rules,
    exit: candidate.exit_rules,
    risk: candidate.parameters.risk,
  };
}

async function loadCandles(sql: ReturnType<typeof getDatabase>, timeframe: string): Promise<StrategyCandleSnapshot[]> {
  const countRows = await sql`
    SELECT COUNT(*) AS total
    FROM market_candles c
    INNER JOIN candle_indicators i
      ON c.instrument = i.instrument AND c.timeframe = i.timeframe AND c.candle_time = i.candle_time
    WHERE c.instrument = 'BTC-USDT' AND c.timeframe = ${timeframe} AND c.confirmed = TRUE
  `;
  const total = Number(countRows[0]?.total ?? 0);
  if (!Number.isSafeInteger(total) || total < 3 || total > MAX_CANDLES) {
    throw new Error(`백테스트 데이터 수가 올바르지 않습니다. (${total}개)`);
  }

  const candles: StrategyCandleSnapshot[] = [];
  for (let offset = 0; offset < total; offset += BATCH_SIZE) {
    const rows = await sql`
      SELECT
        c.candle_time, c.open, c.high, c.low, c.close, c.volume,
        i.ema_20, i.ema_50, i.ema_200, i.rsi_14,
        i.macd, i.macd_signal, i.macd_histogram, i.atr_14,
        i.volume_sma_20, i.return_1, i.return_3, i.return_6, i.return_24
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON c.instrument = i.instrument AND c.timeframe = i.timeframe AND c.candle_time = i.candle_time
      WHERE c.instrument = 'BTC-USDT' AND c.timeframe = ${timeframe} AND c.confirmed = TRUE
      ORDER BY c.candle_time ASC
      LIMIT ${BATCH_SIZE} OFFSET ${offset}
    ` as Array<Record<string, unknown>>;
    for (const row of rows) {
      const parsed = parseStrategyCandleRow(row);
      if (!parsed) throw new Error(`캔들 데이터 변환 실패 (offset=${offset})`);
      candles.push(parsed);
    }
    if (rows.length < BATCH_SIZE) break;
  }
  if (candles.length !== total) throw new Error(`캔들 개수 불일치: 예상 ${total}, 조회 ${candles.length}`);
  return candles;
}

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  const cycleId = request.nextUrl.searchParams.get('cycleId') ?? '1';
  if (!/^[1-9]\d*$/.test(cycleId)) {
    return NextResponse.json({ success: false, error: '올바른 연구 번호가 필요합니다.' }, { status: 400 });
  }

  try {
    const sql = getDatabase();
    const cycles = await sql`
      SELECT id, instrument, timeframe FROM ai_research_cycles
      WHERE id = ${cycleId} LIMIT 1
    `;
    if (cycles.length === 0) return NextResponse.json({ success: false, error: '연구 사이클을 찾을 수 없습니다.' }, { status: 404 });
    const cycle = cycles[0];
    if (cycle.instrument !== 'BTC-USDT' || cycle.timeframe !== '1H') {
      return NextResponse.json({ success: false, error: 'B1 독립 TEST는 BTC-USDT 1H 데이터만 지원합니다.' }, { status: 400 });
    }

    // 후보 번호는 기존 B1 화면과 동일하게 cycle 내 id 오름차순 순번으로 지정한다.
    const candidates = await sql`
      SELECT id, generation, strategy_name, strategy_type, hypothesis, parameters, entry_rules, exit_rules
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
      ORDER BY id ASC LIMIT 1 OFFSET 10
    ` as CandidateRow[];
    if (candidates.length !== 1 || candidates[0].strategy_name !== EXPECTED_CANDIDATE_NAME) {
      return NextResponse.json({ success: false, error: '후보 11번이 예상 전략과 일치하지 않습니다. 안전을 위해 TEST를 중단했습니다.' }, { status: 409 });
    }

    const candidate = candidates[0];
    const validation = validateStrategySpec(reconstructStrategy(candidate, '1H'));
    if (!validation.valid || !validation.strategy) {
      return NextResponse.json({ success: false, error: '저장된 후보 전략 규칙 검증 실패', details: validation.errors }, { status: 422 });
    }
    const strategy: StrategySpec = validation.strategy;
    const conditions = strategy.entry.long?.conditions ?? [];
    const exactCondition = (condition: (typeof conditions)[number], left: string, operator: string, right: string) =>
      condition.left.type === 'FIELD' &&
      condition.left.value === left &&
      condition.operator === operator &&
      condition.right.type === 'FIELD' &&
      condition.right.value === right;
    const frozenRulesMatch =
      Number(candidate.generation) === 2 &&
      strategy.direction === 'LONG_ONLY' &&
      strategy.timeframe === '1H' &&
      strategy.risk.positionSizePct === 15 &&
      strategy.exit.stopLossPct === 0.025 &&
      strategy.exit.takeProfitPct === 0.065 &&
      strategy.exit.maxHoldingBars === 72 &&
      strategy.exit.exitOnOppositeSignal === false &&
      strategy.entry.long?.logic === 'ALL' &&
      !strategy.entry.short &&
      conditions.length === 3 &&
      exactCondition(conditions[0], 'close', 'GT', 'ema_200') &&
      exactCondition(conditions[1], 'ema_20', 'CROSS_ABOVE', 'ema_50') &&
      exactCondition(conditions[2], 'volume', 'GT', 'volume_sma_20');
    if (!frozenRulesMatch) {
      return NextResponse.json({
        success: false,
        error: '후보 11번의 저장 규칙이 고정된 전략 11 규칙과 다릅니다. 안전을 위해 TEST를 실행하지 않았습니다.',
      }, { status: 409 });
    }

    // 기존 평가 라우트와 동일한 시간 순서 60/20/20 분할.
    const allCandles = await loadCandles(sql, '1H');
    const totalCandles = allCandles.length;
    const trainEnd = Math.floor(totalCandles * 0.6);
    const validationEnd = Math.floor(totalCandles * 0.8);
    const testCandles = allCandles.slice(validationEnd);
    // 직전 VALIDATION의 마지막 두 봉만 신호 계산용으로 연결해 TEST 첫 봉 시가 진입을 허용한다.
    // 이 두 봉은 TEST 성과 집계 구간에 포함되지 않으며 포지션도 이월하지 않는다.
    const testWindow = allCandles.slice(validationEnd - 2);
    if (trainEnd < 100 || validationEnd - trainEnd < 50 || testCandles.length < 50) {
      return NextResponse.json({ success: false, error: '독립 TEST 구간의 캔들 수가 충분하지 않습니다.', dataInfo: { totalCandles, train: trainEnd, validation: validationEnd - trainEnd, test: testCandles.length } }, { status: 422 });
    }

    const result = runStrategyBacktest(strategy, testWindow, BACKTEST_CONFIG);
    if (!result.success) return NextResponse.json({ success: false, error: 'B1 백테스트 실행 실패', details: result.errors }, { status: 422 });

    const exitReasons = result.trades.reduce<Record<string, number>>((counts, trade) => {
      counts[trade.exitReason] = (counts[trade.exitReason] ?? 0) + 1;
      return counts;
    }, {});

    return NextResponse.json({
      success: true,
      mode: 'READ_ONLY_INDEPENDENT_TEST',
      candidate: { id: String(candidate.id), number: 11, name: candidate.strategy_name, statusNotChanged: true },
      dataset: {
        instrument: 'BTC-USDT', timeframe: '1H', totalCandles,
        trainCandles: trainEnd, validationCandles: validationEnd - trainEnd,
        testCandles: testCandles.length,
        testStart: testCandles[0].candleTime, testEnd: testCandles[testCandles.length - 1].candleTime,
        split: 'chronological 60% / 20% / 20%; TEST only',
      },
      config: {
        initialCapital: BACKTEST_CONFIG.initialCapital,
        feeRatePct: BACKTEST_CONFIG.feeRatePct,
        slippagePctPerSide: BACKTEST_CONFIG.slippagePct,
        positionSizePct: strategy.risk.positionSizePct,
        firstCandleRule: '첫 보유 1H 봉의 HIGH가 진입 체결가 +0.25% 미만이면 해당 봉 CLOSE 청산',
        stopLossPct: strategy.exit.stopLossPct * 100,
        takeProfitPct: strategy.exit.takeProfitPct * 100,
        maxHoldingBars: strategy.exit.maxHoldingBars,
        stopPriority: true,
      },
      metrics: {
        totalReturnPct: result.totalReturnPct, maxDrawdownPct: result.maxDrawdownPct,
        winRate: result.winRate, profitFactor: result.profitFactor,
        totalTrades: result.totalTrades, winningTrades: result.winningTrades,
        losingTrades: result.losingTrades, totalFees: result.totalFees,
        totalSlippageCost: result.totalSlippageCost, finalCapital: result.finalCapital,
      },
      exitReasons,
      note: '읽기 전용 계산입니다. DB 평가 기록·후보 상태·시장 데이터는 변경하지 않았고 Gemini API도 호출하지 않았습니다.',
    });
  } catch (error) {
    console.error('B1 independent TEST error:', error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'B1 독립 TEST 중 서버 오류가 발생했습니다.' }, { status: 500 });
  }
}
