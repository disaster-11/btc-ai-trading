import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { REGIME_CLASSIFIER_VERSION } from '../../../../lib/regime-classifier-version';
import { REGIME_CLASSIFIER_MARKER, STRATEGY_BACKTEST_CONFIG, STRATEGY_EVALUATION_CONFIG_VERSION, createStrategyEvaluationConfig } from '../../../../lib/strategy-evaluation-config';
import { evaluateStrategyMetrics } from '../../../../lib/strategy-evaluation';
import { validateStrategySpec, type StrategySpec } from '../../../../lib/strategy-spec';
import { runStrategyBacktest } from '../../../../lib/strategy-backtest-engine';
import { parseStrategyCandleRow, validateStrategyCandleSequence, type StrategyCandleSnapshot } from '../../../../lib/strategy-market-data';
import { isResearchAuthorized, unauthorizedResearchResponse } from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const MAX_CANDLES = 100000;
const MINIMUM_TEST_TRADES = 30;
const INTERVAL_MS: Record<string, number> = { '1H': 3600000, '4H': 14400000, '1D': 86400000 };

type RecordValue = Record<string, unknown>;
function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) return value;
  return null;
}
function json(data: RecordValue, status = 200) { return NextResponse.json(data, { status }); }
function reconstruct(candidate: RecordValue, timeframe: string): unknown {
  const p = isRecord(candidate.strategy_snapshot) ? candidate.strategy_snapshot : {};
  return {
    specVersion: p.specVersion,
    name: p.name,
    description: p.description,
    instrument: p.instrument,
    timeframe,
    direction: p.direction,
    strategyType: p.strategyType,
    hypothesis: p.hypothesis,
    targetRegime: p.targetRegime,
    entry: p.entry,
    exit: p.exit,
    risk: p.risk,
  };
}
function fingerprint(candles: StrategyCandleSnapshot[]): string {
  const hash = createHash('sha256');
  for (const candle of candles) hash.update(JSON.stringify(candle)).update('\\n');
  return hash.digest('hex').slice(0, 32);
}
async function loadFutureDataset(sql: ReturnType<typeof getDatabase>, lockbox: RecordValue) {
  const instrument = String(lockbox.instrument);
  const timeframe = String(lockbox.timeframe);
  const freezeTime = Number(lockbox.freeze_candle_time);
  const datasetEndTime = lockbox.dataset_end_time == null ? null : Number(lockbox.dataset_end_time);
  const counts = await sql`
    SELECT
      COUNT(*) FILTER (WHERE c.confirmed = TRUE)::int AS raw_count,
      COUNT(*) FILTER (
        WHERE c.confirmed = TRUE AND i.candle_time IS NOT NULL
          AND r.candle_time IS NOT NULL
          AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
      )::int AS ready_count
    FROM market_candles c
    LEFT JOIN candle_indicators i
      ON i.instrument=c.instrument AND i.timeframe=c.timeframe AND i.candle_time=c.candle_time
    LEFT JOIN market_regimes r
      ON r.instrument=c.instrument AND r.timeframe=c.timeframe AND r.candle_time=c.candle_time
    WHERE c.instrument=${instrument} AND c.timeframe=${timeframe}
      AND c.candle_time > ${freezeTime}
      AND (${datasetEndTime}::bigint IS NULL OR c.candle_time <= ${datasetEndTime})
  `;
  const rawCount = Number(counts[0]?.raw_count ?? 0);
  const readyCount = Number(counts[0]?.ready_count ?? 0);
  if (rawCount !== readyCount) {
    return { ready: false, reason: `동결 이후 캔들 중 지표/현재 레짐 분류기 커버리지가 완성되지 않았습니다. 원본 ${rawCount}개 / 준비 ${readyCount}개.`, candles: [] as StrategyCandleSnapshot[] };
  }
  if (readyCount < 3) {
    return { ready: false, reason: '동결 이후 확정 캔들이 아직 충분히 쌓이지 않았습니다.', candles: [] as StrategyCandleSnapshot[] };
  }
  if (readyCount > MAX_CANDLES) throw new Error(`독립 TEST 데이터가 안전 상한 ${MAX_CANDLES}개를 초과했습니다.`);
  const rows = await sql`
    SELECT c.candle_time,c.open,c.high,c.low,c.close,c.volume,
      i.ema_20,i.ema_50,i.ema_200,i.rsi_14,i.macd,i.macd_signal,
      i.macd_histogram,i.atr_14,i.volume_sma_20,i.return_1,i.return_3,
      i.return_6,i.return_24,r.trend_regime,r.volatility_regime
    FROM market_candles c
    INNER JOIN candle_indicators i
      ON i.instrument=c.instrument AND i.timeframe=c.timeframe AND i.candle_time=c.candle_time
    INNER JOIN market_regimes r
      ON r.instrument=c.instrument AND r.timeframe=c.timeframe AND r.candle_time=c.candle_time
      AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
    WHERE c.instrument=${instrument} AND c.timeframe=${timeframe}
      AND c.confirmed=TRUE AND c.candle_time > ${freezeTime}
      AND (${datasetEndTime}::bigint IS NULL OR c.candle_time <= ${datasetEndTime})
    ORDER BY c.candle_time ASC
  ` as RecordValue[];
  const candles: StrategyCandleSnapshot[] = [];
  for (const row of rows) {
    const candle = parseStrategyCandleRow(row);
    if (!candle) return { ready: false, reason: '독립 TEST 캔들 파싱에 실패했습니다.', candles: [] as StrategyCandleSnapshot[] };
    candles.push(candle);
  }
  if (candles.length !== rawCount) return { ready: false, reason: '독립 TEST 원본 캔들과 파생 데이터 행 수가 일치하지 않습니다.', candles: [] as StrategyCandleSnapshot[] };
  const sequence = validateStrategyCandleSequence(candles);
  if (!sequence.valid) return { ready: false, reason: sequence.errors.join(' '), candles: [] as StrategyCandleSnapshot[] };
  const interval = INTERVAL_MS[timeframe];
  if (candles[0].candleTime - freezeTime !== interval) {
    return { ready: false, reason: '동결 기준 캔들과 첫 독립 TEST 캔들 사이에 시간 누락이 있습니다.', candles: [] as StrategyCandleSnapshot[] };
  }
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].candleTime - candles[i - 1].candleTime !== interval) {
      return { ready: false, reason: `동결 이후 캔들 시간 간격 누락/불일치가 발견되었습니다(index ${i}).`, candles: [] as StrategyCandleSnapshot[] };
    }
  }
  return { ready: true, reason: null, candles };
}

export async function GET(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const sql = getDatabase();
    const rows = await sql`
      SELECT l.id,l.cycle_id,l.instrument,l.timeframe,l.protocol_version,l.code_revision,
        l.status,l.frozen_at,l.freeze_candle_time,l.candidate_count,l.dataset_start_time,
        l.dataset_end_time,l.dataset_candle_count,l.dataset_fingerprint,l.last_error,
        l.executed_at,l.completed_at,
        COUNT(lc.id)::int AS completed_candidates
      FROM ai_research_lockboxes l
      LEFT JOIN ai_research_lockbox_candidates lc ON lc.lockbox_id=l.id AND lc.status='COMPLETED'
      GROUP BY l.id ORDER BY l.id DESC LIMIT 20
    `;
    return json({ success: true, schemaReady: true, lockboxes: rows });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/ai_research_lockboxes|does not exist|undefined table/i.test(message)) {
      return json({ success: true, schemaReady: false, lockboxes: [] });
    }
    throw error;
  }
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) return unauthorizedResearchResponse();
  try {
    const body: unknown = await request.json();
    if (!isRecord(body) || !['freeze','refresh','execute'].includes(String(body.action))) {
      return json({ success: false, error: 'action은 freeze, refresh, execute 중 하나여야 합니다.' }, 400);
    }
    const sql = getDatabase();

    if (body.action === 'freeze') {
      if (Object.keys(body).some((key) => !['action','cycleId'].includes(key))) return json({ success:false,error:'요청 필드가 올바르지 않습니다.' },400);
      const cycleId = parseId(body.cycleId);
      if (!cycleId) return json({ success:false,error:'유효한 cycleId가 필요합니다.' },400);
      const existing = await sql`SELECT id,status FROM ai_research_lockboxes WHERE cycle_id=${cycleId} LIMIT 1`;
      if (existing.length) return json({ success:true, alreadyFrozen:true, lockbox:existing[0] });
      const cycles = await sql`SELECT id,instrument,timeframe,status,research_config FROM ai_research_cycles WHERE id=${cycleId} LIMIT 1`;
      if (!cycles.length) return json({ success:false,error:'연구 사이클을 찾을 수 없습니다.' },404);
      const cycle = cycles[0];
      const config = isRecord(cycle.research_config) ? cycle.research_config : {};
      const protocol = isRecord(config.researchProtocol) ? config.researchProtocol : null;
      if (!protocol || protocol.version !== 'btc-research-protocol-v1') return json({ success:false,error:'새 연구 프로토콜로 생성된 사이클만 미래 독립 TEST 대상으로 동결할 수 있습니다.' },409);
      if (cycle.status !== 'COMPLETED' || cycle.instrument !== 'BTC-USDT' || !INTERVAL_MS[String(cycle.timeframe)]) return json({ success:false,error:'완료된 BTC-USDT 1H/4H/1D 연구 사이클만 동결할 수 있습니다.' },409);
      const latest = await sql`SELECT MAX(candle_time)::bigint AS latest FROM market_candles WHERE instrument=${String(cycle.instrument)} AND timeframe=${String(cycle.timeframe)} AND confirmed=TRUE`;
      const freezeTime = Number(latest[0]?.latest ?? 0);
      if (!Number.isSafeInteger(freezeTime) || freezeTime <= 0) return json({ success:false,error:'동결 기준이 될 최신 확정 캔들이 없습니다.' },422);
      const lockboxes = await sql`
        WITH eligible AS MATERIALIZED (
          SELECT c.id AS candidate_id,
            jsonb_build_object(
              'specVersion',c.parameters->'specVersion',
              'name',c.strategy_name,
              'description',c.parameters->'description',
              'instrument','BTC-USDT',
              'timeframe',${String(cycle.timeframe)}::text,
              'direction',c.parameters->'direction',
              'strategyType',c.strategy_type,
              'hypothesis',c.hypothesis,
              'targetRegime',c.parameters->'targetRegime',
              'entry',c.entry_rules,
              'exit',c.exit_rules,
              'risk',c.parameters->'risk'
            ) AS strategy_snapshot
          FROM ai_strategy_candidates c
          WHERE c.cycle_id=${cycleId} AND c.status='AWAITING_FUTURE_TEST'
            AND EXISTS (
              SELECT 1 FROM ai_strategy_evaluations w
              WHERE w.candidate_id=c.id AND w.dataset_role='VALIDATION'
                AND w.evaluation_stage='WALK_FORWARD' AND w.passed=TRUE
                AND w.evaluation_config->>'evaluationConfigVersion'=${STRATEGY_EVALUATION_CONFIG_VERSION}
                AND w.evaluation_config->>'regimeClassifierVersion'=${REGIME_CLASSIFIER_VERSION}
            )
          ORDER BY c.id
          FOR UPDATE OF c
        ),
        new_lockbox AS (
          INSERT INTO ai_research_lockboxes
            (cycle_id,instrument,timeframe,protocol_version,code_revision,status,freeze_candle_time,candidate_count)
          SELECT ${cycleId},${String(cycle.instrument)},${String(cycle.timeframe)},
            ${String(protocol.version)},${protocol.codeRevision ? String(protocol.codeRevision) : null},
            'WAITING_FOR_DATA',${freezeTime},COUNT(*)::int
          FROM eligible
          HAVING COUNT(*) > 0
          RETURNING id,cycle_id,status,frozen_at,freeze_candle_time,candidate_count
        ),
        inserted_candidates AS (
          INSERT INTO ai_research_lockbox_candidates(lockbox_id,candidate_id,strategy_snapshot,strategy_fingerprint)
          SELECT l.id,e.candidate_id,e.strategy_snapshot,md5(e.strategy_snapshot::text)
          FROM eligible e CROSS JOIN new_lockbox l
          RETURNING id
        )
        SELECT l.id,l.cycle_id,l.status,l.frozen_at,l.freeze_candle_time,l.candidate_count,
          (SELECT COUNT(*)::int FROM inserted_candidates) AS frozen_candidate_count
        FROM new_lockbox l
      `;
      if (!lockboxes.length) return json({ success:false,error:'WALK-FORWARD까지 통과하고 AWAITING_FUTURE_TEST 상태인 후보가 없습니다. 동결할 수 없습니다.' },409);
      return json({ success:true, lockbox:lockboxes[0], frozenCandidateCount:Number(lockboxes[0].frozen_candidate_count), nextAction:'동결 이후 새 캔들이 쌓인 뒤 refresh를 실행합니다.' });
    }

    const lockboxId = parseId(body.lockboxId);
    if (!lockboxId || Object.keys(body).some((key) => !['action','lockboxId'].includes(key))) return json({ success:false,error:'유효한 lockboxId가 필요합니다.' },400);
    const boxes = await sql`SELECT * FROM ai_research_lockboxes WHERE id=${lockboxId} LIMIT 1`;
    if (!boxes.length) return json({ success:false,error:'Lockbox를 찾을 수 없습니다.' },404);
    const lockbox = boxes[0] as RecordValue;

    if (body.action === 'refresh') {
      if (!['FROZEN','WAITING_FOR_DATA'].includes(String(lockbox.status))) return json({ success:false,error:'READY 이후 데이터셋은 변경할 수 없습니다. 실행 전 데이터셋 동결이 유지됩니다.' },409);
      const dataset = await loadFutureDataset(sql,lockbox);
      if (!dataset.ready) {
        await sql`UPDATE ai_research_lockboxes SET status='WAITING_FOR_DATA',last_error=${dataset.reason},updated_at=NOW() WHERE id=${lockboxId} AND status NOT IN ('RUNNING','COMPLETED')`;
        return json({ success:true,ready:false,status:'WAITING_FOR_DATA',reason:dataset.reason,candleCount:dataset.candles.length });
      }
      const candidates = await sql`SELECT candidate_id,strategy_snapshot FROM ai_research_lockbox_candidates WHERE lockbox_id=${lockboxId} ORDER BY id` as RecordValue[];
      const previews = [];
      for (const candidate of candidates) {
        const parsed = validateStrategySpec(reconstruct(candidate,String(lockbox.timeframe)));
        if (!parsed.valid || !parsed.strategy) return json({ success:false,error:'동결 전략 스냅샷 유효성 검증에 실패했습니다.',candidateId:candidate.candidate_id,errors:parsed.errors },422);
        const result = runStrategyBacktest(parsed.strategy as StrategySpec,dataset.candles,STRATEGY_BACKTEST_CONFIG);
        previews.push({candidateId:String(candidate.candidate_id),trades:result.totalTrades,success:result.success});
      }
      const underSampled = previews.filter((p) => !p.success || p.trades < MINIMUM_TEST_TRADES);
      if (underSampled.length) {
        const reason = `모든 후보가 독립 TEST 최소 거래 표본 ${MINIMUM_TEST_TRADES}회를 충족하지 못했습니다: ${underSampled.map((p) => p.candidateId+':'+p.trades).join(', ')}. 추가 미래 데이터가 필요합니다.`;
        await sql`UPDATE ai_research_lockboxes SET status='WAITING_FOR_DATA',last_error=${reason},updated_at=NOW() WHERE id=${lockboxId}`;
        return json({ success:true,ready:false,status:'WAITING_FOR_DATA',reason,candleCount:dataset.candles.length,candidatePreflight:previews });
      }
      const dataFingerprint = fingerprint(dataset.candles);
      const startTime = dataset.candles[0].candleTime;
      const endTime = dataset.candles[dataset.candles.length-1].candleTime;
      const updated = await sql`
        UPDATE ai_research_lockboxes
        SET status='READY',dataset_start_time=${startTime},dataset_end_time=${endTime},
          dataset_candle_count=${dataset.candles.length},dataset_fingerprint=${dataFingerprint},
          last_error=NULL,updated_at=NOW()
        WHERE id=${lockboxId} AND status IN ('FROZEN','WAITING_FOR_DATA')
        RETURNING id,status,dataset_start_time,dataset_end_time,dataset_candle_count,dataset_fingerprint
      `;
      if (!updated.length) return json({ success:false,error:'Lockbox 상태가 변경되어 READY 전환을 완료하지 못했습니다.' },409);
      return json({ success:true,ready:true,lockbox:updated[0],candidatePreflight:previews });
    }

    if (body.action === 'execute') {
      const claimed = await sql`
        UPDATE ai_research_lockboxes SET status='RUNNING',locked_until=NOW()+INTERVAL '10 minutes',
          executed_at=COALESCE(executed_at,NOW()),last_error=NULL,updated_at=NOW()
        WHERE id=${lockboxId} AND (status IN ('READY','FAILED') OR (status='RUNNING' AND locked_until<NOW()))
        RETURNING *
      `;
      if (!claimed.length) return json({ success:false,error:'Lockbox가 READY 상태가 아니거나 다른 실행이 진행 중입니다.' },409);
      const active = claimed[0] as RecordValue;
      try {
        const dataset = await loadFutureDataset(sql,active);
        if (!dataset.ready) throw new Error(dataset.reason ?? '미래 데이터 준비 상태를 확인할 수 없습니다.');
        const dataFingerprint = fingerprint(dataset.candles);
        if (dataFingerprint !== active.dataset_fingerprint
          || dataset.candles[0].candleTime !== Number(active.dataset_start_time)
          || dataset.candles[dataset.candles.length-1].candleTime !== Number(active.dataset_end_time)
          || dataset.candles.length !== Number(active.dataset_candle_count)) {
          throw new Error('동결된 독립 TEST 데이터 fingerprint가 변경되었습니다. 실행을 차단합니다.');
        }
        const candidates = await sql`SELECT id,candidate_id,strategy_snapshot,status FROM ai_research_lockbox_candidates WHERE lockbox_id=${lockboxId} ORDER BY id` as RecordValue[];
        const results = [];
        for (const candidate of candidates) {
          if (candidate.status === 'COMPLETED') { results.push({candidateId:String(candidate.candidate_id),reused:true}); continue; }
          const parsed = validateStrategySpec(reconstruct(candidate,String(active.timeframe)));
          if (!parsed.valid || !parsed.strategy) throw new Error(`동결 후보 ${candidate.candidate_id}의 전략 스냅샷 검증 실패: ${parsed.errors.join(' ')}`);
          const backtest = runStrategyBacktest(parsed.strategy as StrategySpec,dataset.candles,STRATEGY_BACKTEST_CONFIG);
          if (!backtest.success) throw new Error(`후보 ${candidate.candidate_id} 백테스트 실패: ${backtest.errors.join(' ')}`);
          const outcome = evaluateStrategyMetrics(backtest as unknown as RecordValue);
          const config = createStrategyEvaluationConfig({
            purpose:'FUTURE_INDEPENDENT_LOCKBOX_TEST',
            lockboxId:String(lockboxId),
            protocolVersion:String(active.protocol_version),
            datasetFingerprint:dataFingerprint,
            freezeCandleTime:Number(active.freeze_candle_time),
            minimumTrades:MINIMUM_TEST_TRADES,
            resultIsolatedFromGeneration:true,
            resultIsolatedFromLearning:true,
          });
          await sql`
            INSERT INTO ai_strategy_evaluations
              (candidate_id,evaluation_stage,dataset_role,start_time,end_time,total_return_pct,
               max_drawdown_pct,win_rate,profit_factor,total_trades,total_fees,slippage_cost,
               passed,rejection_reason,metrics,evaluation_config,created_at)
            VALUES
              (${String(candidate.candidate_id)},'FUTURE_LOCKBOX_TEST','TEST',
               ${dataset.candles[0].candleTime},${dataset.candles[dataset.candles.length-1].candleTime},
               ${outcome.metrics.totalReturnPct},${outcome.metrics.maxDrawdownPct},
               ${outcome.metrics.winRate},${outcome.metrics.profitFactor},${outcome.metrics.totalTrades},
               ${outcome.metrics.totalFees},${outcome.metrics.slippageCost},${outcome.passed},
               ${outcome.rejectionReason},${JSON.stringify({...outcome.metrics,tradeLedger:backtest.trades})}::jsonb,
               ${JSON.stringify(config)}::jsonb,NOW())
            ON CONFLICT DO NOTHING
          `;
          const evalRows = await sql`
            SELECT id,passed,total_trades FROM ai_strategy_evaluations
            WHERE candidate_id=${String(candidate.candidate_id)}
              AND evaluation_stage='FUTURE_LOCKBOX_TEST' AND dataset_role='TEST'
              AND evaluation_config->>'lockboxId'=${String(lockboxId)}
              AND evaluation_config->>'datasetFingerprint'=${dataFingerprint}
            ORDER BY id DESC LIMIT 1
          `;
          if (!evalRows.length) throw new Error('독립 TEST 평가 결과를 저장하지 못했습니다.');
          await sql`
            UPDATE ai_research_lockbox_candidates
            SET status='COMPLETED',evaluation_id=${String(evalRows[0].id)},completed_at=NOW()
            WHERE id=${String(candidate.id)} AND status='PENDING'
          `;
          await sql`
            UPDATE ai_strategy_candidates
            SET status=${evalRows[0].passed === true ? 'PASSED' : 'REJECTED'},
                rejection_reason=${evalRows[0].passed === true ? null : '미래 독립 TEST 기준을 통과하지 못했습니다.'},
                updated_at=NOW()
            WHERE id=${String(candidate.candidate_id)} AND status='AWAITING_FUTURE_TEST'
          `;
          results.push({candidateId:String(candidate.candidate_id),evaluationId:String(evalRows[0].id),passed:evalRows[0].passed,totalTrades:evalRows[0].total_trades});
        }
        const pending = await sql`SELECT COUNT(*)::int AS total FROM ai_research_lockbox_candidates WHERE lockbox_id=${lockboxId} AND status<>'COMPLETED'`;
        if (Number(pending[0]?.total) !== 0) throw new Error('아직 완료되지 않은 후보가 남아 있습니다.');
        await sql`UPDATE ai_research_lockboxes SET status='COMPLETED',locked_until=NULL,completed_at=NOW(),last_error=NULL,updated_at=NOW() WHERE id=${lockboxId} AND status='RUNNING'`;
        return json({success:true,status:'COMPLETED',lockboxId,results,summary:{evaluated:results.length,passed:results.filter((r) => r.passed===true).length}});
      } catch (error) {
        const message = error instanceof Error ? error.message : '독립 TEST 실행에 실패했습니다.';
        await sql`UPDATE ai_research_lockboxes SET status='FAILED',locked_until=NULL,last_error=${message},updated_at=NOW() WHERE id=${lockboxId} AND status='RUNNING'`;
        return json({success:false,status:'FAILED',lockboxId,error:message},500);
      }
    }
    return json({success:false,error:'지원하지 않는 action입니다.'},400);
  } catch (error) {
    return json({success:false,error:error instanceof Error ? error.message : 'Lockbox 처리 중 오류가 발생했습니다.'},500);
  }
}
