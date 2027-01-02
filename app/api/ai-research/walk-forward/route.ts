import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { REGIME_CLASSIFIER_VERSION } from '../../../../lib/regime-classifier-version';
import { REGIME_CLASSIFIER_MARKER, STRATEGY_BACKTEST_CONFIG, STRATEGY_EVALUATION_CONFIG_VERSION, createStrategyEvaluationConfig } from '../../../../lib/strategy-evaluation-config';
import { verifyResearchDatasetSnapshot } from '../../../../lib/research-data-readiness';
import { RESEARCH_WALK_FORWARD } from '../../../../lib/research-protocol';
import { validateStrategySpec, type StrategySpec } from '../../../../lib/strategy-spec';
import { runStrategyBacktest } from '../../../../lib/strategy-backtest-engine';
import { parseStrategyCandleRow, type StrategyCandleSnapshot } from '../../../../lib/strategy-market-data';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const BATCH_SIZE = 5000;
const MAX_CANDLES = 100000;
const FOLD_COUNT = RESEARCH_WALK_FORWARD.folds;
const MIN_TRADES_PER_FOLD = 5;
const MIN_TOTAL_TRADES = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) return value;
  return null;
}

function reconstructStrategy(candidate: Record<string, unknown>, timeframe: string): unknown {
  const parameters = isRecord(candidate.parameters) ? candidate.parameters : {};
  return {
    specVersion: parameters.specVersion,
    name: candidate.strategy_name,
    description: parameters.description,
    instrument: 'BTC-USDT',
    timeframe,
    direction: parameters.direction,
    strategyType: candidate.strategy_type,
    hypothesis: candidate.hypothesis,
    targetRegime: parameters.targetRegime,
    entry: candidate.entry_rules,
    exit: candidate.exit_rules,
    risk: parameters.risk,
  };
}

async function loadCandles(sql: ReturnType<typeof getDatabase>, timeframe: string, latestCandleTime?: number): Promise<StrategyCandleSnapshot[]> {
  const countRows = await sql`
    SELECT COUNT(*)::int AS total
    FROM market_candles c
    INNER JOIN candle_indicators i
      ON i.instrument = c.instrument AND i.timeframe = c.timeframe AND i.candle_time = c.candle_time
    WHERE c.instrument = 'BTC-USDT' AND c.timeframe = ${timeframe} AND c.confirmed = TRUE
      AND (${latestCandleTime ?? null}::bigint IS NULL OR c.candle_time <= ${latestCandleTime ?? null})
      AND EXISTS (
        SELECT 1 FROM market_regimes r
        WHERE r.instrument = c.instrument AND r.timeframe = c.timeframe
          AND r.candle_time = c.candle_time
          AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
      )
  `;
  const total = Number(countRows[0]?.total ?? 0);
  if (!Number.isSafeInteger(total) || total < 400 || total > MAX_CANDLES) {
    throw new Error(`WALK-FORWARD 데이터 수가 올바르지 않습니다: ${total}`);
  }

  const candles: StrategyCandleSnapshot[] = [];
  for (let offset = 0; offset < total; offset += BATCH_SIZE) {
    const rows = await sql`
      SELECT c.candle_time, c.open, c.high, c.low, c.close, c.volume,
        i.ema_20, i.ema_50, i.ema_200, i.rsi_14, i.macd, i.macd_signal,
        i.macd_histogram, i.atr_14, i.volume_sma_20, i.return_1, i.return_3,
        i.return_6, i.return_24, r.trend_regime, r.volatility_regime
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON i.instrument = c.instrument AND i.timeframe = c.timeframe AND i.candle_time = c.candle_time
      LEFT JOIN market_regimes r
        ON r.instrument = c.instrument AND r.timeframe = c.timeframe AND r.candle_time = c.candle_time
      WHERE c.instrument = 'BTC-USDT' AND c.timeframe = ${timeframe} AND c.confirmed = TRUE
        AND (${latestCandleTime ?? null}::bigint IS NULL OR c.candle_time <= ${latestCandleTime ?? null})
      ORDER BY c.candle_time ASC
      LIMIT ${BATCH_SIZE} OFFSET ${offset}
    ` as Array<Record<string, unknown>>;
    for (const row of rows) {
      const parsed = parseStrategyCandleRow(row);
      if (!parsed) throw new Error(`WALK-FORWARD 캔들 데이터 변환 실패: ${candles.length}`);
      candles.push(parsed);
    }
  }
  if (candles.length !== total) throw new Error(`WALK-FORWARD 캔들 수 불일치: ${candles.length}/${total}`);
  return candles;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const body: unknown = await request.json();
    if (!isRecord(body) || Object.keys(body).some((key) => key !== 'cycleId')) {
      return NextResponse.json({ success: false, error: '요청 데이터 구조가 올바르지 않습니다.' }, { status: 400 });
    }
    const cycleId = parsePositiveId(body.cycleId);
    if (!cycleId) return NextResponse.json({ success: false, error: '올바른 cycleId가 필요합니다.' }, { status: 400 });

    const sql = getDatabase();
    const cycles = await sql`SELECT id, instrument, timeframe, status, research_config FROM ai_research_cycles WHERE id = ${cycleId} LIMIT 1`;
    if (cycles.length === 0) return NextResponse.json({ success: false, error: '연구 사이클을 찾을 수 없습니다.' }, { status: 404 });
    const cycle = cycles[0];
    const researchConfig = isRecord(cycle.research_config) ? cycle.research_config : {};
    const isFutureLockboxProtocol = isRecord(researchConfig.researchProtocol);
    const dataSnapshot = isRecord(researchConfig.dataSnapshot) ? researchConfig.dataSnapshot : {};
    const snapshotLatestCandleTime = Number(dataSnapshot.latestCandleTime);
    const architectureVersion = Number(researchConfig.researchArchitectureVersion ?? 1);
    if (architectureVersion < 8 || researchConfig.regimeClassifierVersion !== REGIME_CLASSIFIER_VERSION) {
      return NextResponse.json({ success: false, error: '이전 연구 아키텍처 또는 레짐 분류기 버전의 사이클은 현재 WALK-FORWARD 파이프라인에서 사용할 수 없습니다. 새 데이터 스냅샷으로 연구 사이클을 생성하세요.' }, { status: 409 });
    }
    if (!Number.isSafeInteger(snapshotLatestCandleTime) || snapshotLatestCandleTime <= 0) {
      return NextResponse.json({ success: false, error: '연구 데이터 스냅샷이 없어 WALK-FORWARD를 실행할 수 없습니다.' }, { status: 422 });
    }
    const snapshotCheck = await verifyResearchDatasetSnapshot(sql, String(cycle.instrument), String(cycle.timeframe), dataSnapshot);
    if (!snapshotCheck.valid) {
      return NextResponse.json({ success: false, error: snapshotCheck.reason ?? '연구 데이터 스냅샷 검증에 실패했습니다.' }, { status: 409 });
    }
    if (cycle.instrument !== 'BTC-USDT' || !['1H', '4H', '1D'].includes(String(cycle.timeframe))) {
      return NextResponse.json({ success: false, error: '지원하지 않는 연구 대상입니다.' }, { status: 400 });
    }
    if (String(cycle.status) !== 'COMPLETED') {
      return NextResponse.json({ success: false, error: `현재 상태에서는 WALK-FORWARD를 실행할 수 없습니다: ${cycle.status}` }, { status: 409 });
    }

    const candidates = await sql`
      SELECT c.id, c.strategy_name, c.strategy_type, c.hypothesis, c.parameters, c.entry_rules, c.exit_rules
      FROM ai_strategy_candidates c
      WHERE c.cycle_id = ${cycleId} AND c.status = 'TESTING'
        AND EXISTS (
          SELECT 1 FROM ai_strategy_evaluations e
          WHERE e.candidate_id = c.id AND e.dataset_role = 'VALIDATION'
            AND e.evaluation_stage = 'VALIDATION'
             AND e.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
             AND e.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
             AND e.passed = TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM ai_strategy_evaluations w
          WHERE w.candidate_id = c.id AND w.dataset_role = 'VALIDATION'
            AND w.evaluation_stage = 'WALK_FORWARD'
            AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
            AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
        )
      ORDER BY c.id ASC LIMIT 10
    ` as Array<Record<string, unknown>>;
    if (candidates.length === 0) {
      await sql`
        UPDATE ai_strategy_candidates c
        SET status = 'REJECTED', rejection_reason = w.rejection_reason, updated_at = NOW()
        FROM ai_strategy_evaluations w
        WHERE c.cycle_id = ${cycleId} AND c.status = 'TESTING'
          AND w.candidate_id = c.id
          AND w.evaluation_stage = 'WALK_FORWARD' AND w.dataset_role = 'VALIDATION'
          AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
          AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
          AND w.passed = FALSE
      `;
      const eligibilityRows = await sql`
        SELECT
          COUNT(*) FILTER (
            WHERE EXISTS (
              SELECT 1 FROM ai_strategy_evaluations t
              WHERE t.candidate_id = c.id AND t.dataset_role = 'TRAIN'
                AND t.evaluation_stage = 'TRAINING'
                AND t.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
                AND t.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
                AND t.passed = TRUE
            )
          )::int AS trainPassedCandidates,
          COUNT(*) FILTER (
            WHERE EXISTS (
                SELECT 1 FROM ai_strategy_evaluations v
                WHERE v.candidate_id = c.id
                  AND v.evaluation_stage = 'VALIDATION'
                  AND v.dataset_role = 'VALIDATION'
                  AND v.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
                  AND v.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
                  AND v.passed = TRUE
              )
          )::int AS validationPassedCandidates,
          COUNT(*) FILTER (
            WHERE EXISTS (
              SELECT 1 FROM ai_strategy_evaluations w
              WHERE w.candidate_id = c.id
                AND w.evaluation_stage = 'WALK_FORWARD'
                AND w.dataset_role = 'VALIDATION'
                AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
                AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
            )
          )::int AS alreadyWalkForwardEvaluated
        FROM ai_strategy_candidates c
        WHERE c.cycle_id = ${cycleId}
      `;
      const existingRows = await sql`
        SELECT
          c.id AS "candidateId",
          c.strategy_name AS "strategyName",
          e.total_return_pct AS "totalReturnPct",
          e.max_drawdown_pct AS "worstDrawdownPct",
          e.profit_factor AS "profitFactor",
          e.total_trades AS "totalTrades",
          COALESCE(e.passed, FALSE) AS passed,
          COALESCE(e.rejection_reason, c.rejection_reason) AS "rejectionReason",
          e.metrics
        FROM ai_strategy_candidates c
        LEFT JOIN LATERAL (
          SELECT id, total_return_pct, max_drawdown_pct, profit_factor,
            total_trades, passed, rejection_reason, metrics
          FROM ai_strategy_evaluations
          WHERE candidate_id = c.id
            AND evaluation_stage = 'WALK_FORWARD'
            AND dataset_role = 'VALIDATION'
            AND evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
            AND evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        ) e ON TRUE
        WHERE c.cycle_id = ${cycleId}
          AND EXISTS (
            SELECT 1 FROM ai_strategy_evaluations v
            WHERE v.candidate_id = c.id
              AND v.evaluation_stage = 'VALIDATION'
              AND v.dataset_role = 'VALIDATION'
              AND v.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
              AND v.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
              AND v.passed = TRUE
          )
          AND (e.id IS NOT NULL OR c.status = 'REJECTED')
        ORDER BY c.id ASC
      ` as Array<Record<string, unknown>>;
      const eligibility = eligibilityRows[0] ?? {};
      const validationPassed = Number(eligibility.validationPassedCandidates ?? 0);
      const existingPassed = existingRows.filter((row) => row.passed === true || row.passed === 't').length;
      const existingRejected = existingRows.length - existingPassed;
      const message = validationPassed === 0
        ? 'VALIDATION 통과 후보가 없어 WALK-FORWARD를 실행하지 않았습니다. TRAIN 통과 후보를 VALIDATION에서 다시 통과시키는 것이 다음 단계입니다.'
        : '모든 VALIDATION 통과 후보의 WALK-FORWARD 평가가 이미 완료되었습니다. 기존 평가 결과를 다시 표시합니다.';
      return NextResponse.json({
        success: true,
        message,
        cycleId,
        hasMore: false,
        summary: { evaluated: existingRows.length, passed: existingPassed, rejected: existingRejected },
        reusedExistingResults: true,
        eligibility: {
          trainPassedCandidates: Number(eligibility.trainPassedCandidates ?? 0),
          validationPassedCandidates: validationPassed,
          alreadyWalkForwardEvaluated: Number(eligibility.alreadyWalkForwardEvaluated ?? 0),
        },
        results: existingRows,
      });
    }

    const candles = await loadCandles(sql, String(cycle.timeframe), snapshotLatestCandleTime);
    const developmentEnd = Math.floor(candles.length * RESEARCH_WALK_FORWARD.developmentRatio);
    const foldSize = Math.floor(developmentEnd / FOLD_COUNT);
    if (foldSize < 50) return NextResponse.json({ success: false, error: '각 WALK-FORWARD 구간에 사용할 데이터가 부족합니다.' }, { status: 422 });
    const folds = Array.from({ length: FOLD_COUNT }, (_, index) => {
      const start = index * foldSize;
      const end = index === FOLD_COUNT - 1 ? developmentEnd : (index + 1) * foldSize;
      return { index: index + 1, candles: candles.slice(start, end) };
    });

    const results: Array<Record<string, unknown>> = [];
    for (const candidate of candidates) {
      const candidateId = String(candidate.id);
      const validation = validateStrategySpec(reconstructStrategy(candidate, String(cycle.timeframe)));
      if (!validation.valid || !validation.strategy || !validation.strategy.targetRegime) {
        const reason = validation.errors.join(' ') || '목표 레짐이 없습니다.';
        await sql`UPDATE ai_strategy_candidates SET status = 'REJECTED', rejection_reason = ${reason}, updated_at = NOW() WHERE id = ${candidateId} AND status = 'TESTING'`;
        results.push({ candidateId, strategyName: candidate.strategy_name, passed: false, error: reason });
        continue;
      }
      const strategy: StrategySpec = validation.strategy;
      const foldResults = folds.map((fold) => {
        const result = runStrategyBacktest(strategy, fold.candles, STRATEGY_BACKTEST_CONFIG);
        const grossProfit = result.trades.reduce((sum, trade) => sum + Math.max(0, trade.netPnl), 0);
        const grossLoss = result.trades.reduce((sum, trade) => sum + Math.max(0, -trade.netPnl), 0);
        return {
          fold: fold.index,
          startTime: fold.candles[0].candleTime,
          endTime: fold.candles[fold.candles.length - 1].candleTime,
          success: result.success,
          totalReturnPct: result.totalReturnPct,
          maxDrawdownPct: result.maxDrawdownPct,
          profitFactor: result.profitFactor,
          totalTrades: result.totalTrades,
          winningTrades: result.winningTrades,
          losingTrades: result.losingTrades,
          grossProfit,
          grossLoss,
          totalFees: result.totalFees,
          slippageCost: result.totalSlippageCost,
          entryRegimeBreakdown: result.entryRegimeBreakdown,
          errors: result.errors,
        };
      });
      const successful = foldResults.filter((item) => item.success);
      const totalTrades = successful.reduce((sum, item) => sum + item.totalTrades, 0);
      const totalWins = successful.reduce((sum, item) => sum + item.winningTrades, 0);
      const totalLosses = successful.reduce((sum, item) => sum + item.losingTrades, 0);
      const profitableFolds = successful.filter((item) => item.totalReturnPct > 0).length;
      const adequateFolds = successful.filter((item) => item.totalTrades >= MIN_TRADES_PER_FOLD).length;
      const meanReturnPct = successful.length ? successful.reduce((sum, item) => sum + item.totalReturnPct, 0) / successful.length : 0;
      const worstDrawdownPct = successful.length ? Math.max(...successful.map((item) => item.maxDrawdownPct)) : 100;
      const grossProfit = successful.reduce((sum, item) => sum + item.grossProfit, 0);
      const grossLoss = successful.reduce((sum, item) => sum + item.grossLoss, 0);
      const totalFees = successful.reduce((sum, item) => sum + item.totalFees, 0);
      const slippageCost = successful.reduce((sum, item) => sum + item.slippageCost, 0);
      const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;
      const passed = successful.length === FOLD_COUNT && totalTrades >= MIN_TOTAL_TRADES &&
        adequateFolds >= 3 && profitableFolds >= 3 && meanReturnPct > 0 &&
        profitFactor !== null && profitFactor >= 1.2 && worstDrawdownPct <= 25;
      const rejectionReason = passed ? null : [
        successful.length !== FOLD_COUNT ? '모든 WALK-FORWARD 구간의 계산이 완료되지 않았습니다.' : '',
        totalTrades < MIN_TOTAL_TRADES ? `전체 거래 수가 ${MIN_TOTAL_TRADES}회 미만입니다.` : '',
        adequateFolds < 3 ? '거래 표본이 충분한 구간이 3개 미만입니다.' : '',
        profitableFolds < 3 ? '수익 구간이 3개 미만입니다.' : '',
        meanReturnPct <= 0 ? '구간 평균 수익률이 0 이하입니다.' : '',
        profitFactor === null || profitFactor < 1.2 ? '통합 Profit Factor가 1.2 미만입니다.' : '',
        worstDrawdownPct > 25 ? '구간 최대 낙폭이 25%를 초과했습니다.' : '',
      ].filter(Boolean).join(' ');

      await sql`
        INSERT INTO ai_strategy_evaluations (
          candidate_id, evaluation_stage, dataset_role, start_time, end_time,
          total_return_pct, max_drawdown_pct, win_rate, profit_factor, total_trades,
          total_fees, slippage_cost, passed, rejection_reason, metrics, evaluation_config, created_at
        )
        VALUES (
          ${candidateId}, 'WALK_FORWARD', 'VALIDATION',
          ${folds[0].candles[0].candleTime}, ${folds[FOLD_COUNT - 1].candles[folds[FOLD_COUNT - 1].candles.length - 1].candleTime},
          ${meanReturnPct}, ${worstDrawdownPct}, ${totalTrades > 0 ? (totalWins / totalTrades) * 100 : 0},
          ${profitFactor}, ${totalTrades}, ${totalFees}, ${slippageCost}, ${passed}, ${rejectionReason},
          ${JSON.stringify({ foldCount: FOLD_COUNT, profitableFolds, adequateFolds, totalWins, totalLosses, meanReturnPct, worstDrawdownPct, foldResults })}::jsonb,
          ${JSON.stringify(createStrategyEvaluationConfig({ method: RESEARCH_WALK_FORWARD.method, reservedFinalHoldoutPct: 20, minimumTradesPerFold: MIN_TRADES_PER_FOLD, minimumTotalTrades: MIN_TOTAL_TRADES, regimeFilterApplied: true, targetRegime: strategy.targetRegime }))}::jsonb,
          NOW()
        )
      `;
      if (!passed) {
        await sql`UPDATE ai_strategy_candidates SET status = 'REJECTED', rejection_reason = ${rejectionReason}, updated_at = NOW() WHERE id = ${candidateId} AND status = 'TESTING'`;
      } else if (isFutureLockboxProtocol) {
        // A successful stability check is not an independent TEST pass.
        // Keep it explicitly eligible for a future, frozen lockbox instead
        // of leaving it in the ambiguous generic TESTING state.
        await sql`UPDATE ai_strategy_candidates
          SET status = 'AWAITING_FUTURE_TEST', rejection_reason = NULL, updated_at = NOW()
          WHERE id = ${candidateId} AND status = 'TESTING'`;
      }
      results.push({ candidateId, strategyName: candidate.strategy_name, targetRegime: strategy.targetRegime, passed, totalTrades, meanReturnPct, profitFactor, worstDrawdownPct, profitableFolds, adequateFolds, rejectionReason, folds: foldResults });
    }

    const remainingRows = await sql`
      SELECT COUNT(*)::int AS count
      FROM ai_strategy_candidates c
      WHERE c.cycle_id = ${cycleId}
        AND c.status = 'TESTING'
        AND EXISTS (
          SELECT 1 FROM ai_strategy_evaluations v
          WHERE v.candidate_id = c.id
            AND v.dataset_role = 'VALIDATION'
            AND v.evaluation_stage = 'VALIDATION'
            AND v.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
            AND v.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
            AND v.passed = TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM ai_strategy_evaluations w
          WHERE w.candidate_id = c.id
            AND w.dataset_role = 'VALIDATION'
            AND w.evaluation_stage = 'WALK_FORWARD'
             AND w.evaluation_config->>'evaluationConfigVersion' = ${STRATEGY_EVALUATION_CONFIG_VERSION}
             AND w.evaluation_config->>'regimeClassifierVersion' = ${REGIME_CLASSIFIER_VERSION}
        )
    `;
    const hasMore = Number(remainingRows[0]?.count ?? 0) > 0;

    return NextResponse.json({
      success: true,
      message: hasMore ? 'WALK-FORWARD 일부 묶음 평가가 완료되었습니다.' : 'WALK-FORWARD 시간순 구간 검증이 완료되었습니다. 마지막 20% 데이터는 독립 TEST용으로 제외했습니다.',
      cycleId,
      dataInfo: { totalCandles: candles.length, developmentCandles: developmentEnd, reservedHoldoutCandles: candles.length - developmentEnd, foldCount: FOLD_COUNT, foldSize },
      summary: { evaluated: results.length, passed: results.filter((item) => item.passed === true).length, rejected: results.filter((item) => item.passed === false).length },
      hasMore,
      results,
      warning: '고정된 전략을 시간순 구간에서 반복 평가하는 안정성 검사입니다. 각 구간별 재최적화를 수행하는 별도 파라미터 학습은 하지 않습니다.',
    });
  } catch (error) {
    console.error('AI research WALK-FORWARD error:', error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'WALK-FORWARD 평가 중 서버 오류가 발생했습니다.' }, { status: 500 });
  }
}
