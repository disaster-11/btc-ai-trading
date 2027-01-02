import { getDatabase } from './db';
import { REGIME_CLASSIFIER_MARKER } from './strategy-evaluation-config';

const TIMEFRAME_INTERVAL_MS: Record<string, number> = {
  '1H': 60 * 60 * 1000,
  '4H': 4 * 60 * 60 * 1000,
  '1D': 24 * 60 * 60 * 1000,
};

const MINIMUM_CANDLES = 1000;
const MINIMUM_COVERAGE = 0.995;

type Database = ReturnType<typeof getDatabase>;

export interface ResearchDataReadiness {
  ready: boolean;
  instrument: string;
  timeframe: string;
  candleCount: number;
  oldestCandleTime: number | null;
  latestCandleTime: number | null;
  latestObservedCandleTime: number | null;
  latestCandleCloseTime: number | null;
  researchDataEndTime: number | null;
  ageHours: number | null;
  gapCount: number;
  indicatorCoveragePct: number;
  regimeCoveragePct: number;
  checks: {
    minimumHistory: boolean;
    freshness: boolean;
    noGaps: boolean;
    indicatorsComplete: boolean;
    regimesComplete: boolean;
  };
  blockers: string[];
}

export async function getResearchDataReadiness(
  sql: Database,
  instrument: string,
  timeframe: string,
): Promise<ResearchDataReadiness> {
  const intervalMs = TIMEFRAME_INTERVAL_MS[timeframe];
  if (!intervalMs) throw new Error(`Unsupported timeframe: ${timeframe}`);

  // Lockbox TEST data is permanently excluded from ordinary research.
  // Use the earliest frozen candle boundary and fail closed if the lockbox
  // schema is unavailable.
  const lockboxRows = await sql`
    SELECT MIN(freeze_candle_time)::text AS research_data_end_time
    FROM ai_research_lockboxes
    WHERE instrument = ${instrument} AND timeframe = ${timeframe}
  `;
  const researchDataEndTime = lockboxRows[0]?.research_data_end_time == null
    ? null
    : Number(lockboxRows[0].research_data_end_time);

  const observedRows = await sql`
    SELECT MAX(candle_time)::text AS latest_observed_candle_time
    FROM market_candles
    WHERE instrument = ${instrument} AND timeframe = ${timeframe} AND confirmed = TRUE
  `;
  const latestObservedCandleTime = observedRows[0]?.latest_observed_candle_time == null
    ? null
    : Number(observedRows[0].latest_observed_candle_time);

  const rows = await sql`
    WITH candle_rows AS (
      SELECT
        candle_time,
        LAG(candle_time) OVER (ORDER BY candle_time) AS previous_time
      FROM market_candles
      WHERE instrument = ${instrument}
        AND timeframe = ${timeframe}
        AND confirmed = TRUE
        AND (${researchDataEndTime}::bigint IS NULL OR candle_time <= ${researchDataEndTime})
    ),
    candle_stats AS (
      SELECT
        COUNT(*)::int AS candle_count,
        MIN(candle_time)::text AS oldest_candle_time,
        MAX(candle_time)::text AS latest_candle_time,
        COUNT(*) FILTER (
          WHERE previous_time IS NOT NULL
            AND candle_time - previous_time > ${intervalMs}
        )::int AS gap_count
      FROM candle_rows
    ),
    indicator_stats AS (
      SELECT COUNT(DISTINCT c.candle_time)::int AS covered_count
      FROM market_candles c
      INNER JOIN candle_indicators i
        ON i.instrument = c.instrument
        AND i.timeframe = c.timeframe
        AND i.candle_time = c.candle_time
      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
        AND (${researchDataEndTime}::bigint IS NULL OR c.candle_time <= ${researchDataEndTime})
        AND i.ema_200 IS NOT NULL
        AND i.rsi_14 IS NOT NULL
        AND i.atr_14 IS NOT NULL
    ),
    regime_stats AS (
      SELECT COUNT(DISTINCT c.candle_time)::int AS covered_count
      FROM market_candles c
      INNER JOIN market_regimes r
        ON r.instrument = c.instrument
        AND r.timeframe = c.timeframe
        AND r.candle_time = c.candle_time
        AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
        AND (${researchDataEndTime}::bigint IS NULL OR c.candle_time <= ${researchDataEndTime})
    )
    SELECT
      candle_stats.candle_count,
      candle_stats.oldest_candle_time,
      candle_stats.latest_candle_time,
      candle_stats.gap_count,
      indicator_stats.covered_count AS indicator_count,
      regime_stats.covered_count AS regime_count
    FROM candle_stats, indicator_stats, regime_stats
  `;

  const row = rows[0] ?? {};
  const candleCount = Number(row.candle_count ?? 0);
  const indicatorCount = Number(row.indicator_count ?? 0);
  const regimeCount = Number(row.regime_count ?? 0);
  const gapCount = Number(row.gap_count ?? 0);
  const oldestCandleTime = row.oldest_candle_time == null ? null : Number(row.oldest_candle_time);
  const latestCandleTime = row.latest_candle_time == null ? null : Number(row.latest_candle_time);
  // Freshness tracks the live feed, while research history remains capped at the lockbox boundary.
  const latestCandleCloseTime = latestObservedCandleTime === null ? null : latestObservedCandleTime + intervalMs;
  const ageHours = latestCandleCloseTime === null
    ? null
    : Math.max(0, (Date.now() - latestCandleCloseTime) / (60 * 60 * 1000));
  const indicatorCoveragePct = candleCount > 0 ? indicatorCount / candleCount * 100 : 0;
  const regimeCoveragePct = candleCount > 0 ? regimeCount / candleCount * 100 : 0;

  const checks = {
    minimumHistory: candleCount >= MINIMUM_CANDLES,
    freshness: ageHours !== null && ageHours <= (intervalMs * 3) / (60 * 60 * 1000),
    noGaps: gapCount === 0,
    indicatorsComplete: indicatorCoveragePct >= MINIMUM_COVERAGE * 100,
    regimesComplete: regimeCount === candleCount,
  };

  const blockers: string[] = [];
  if (!checks.minimumHistory) blockers.push(`확정 캔들이 최소 ${MINIMUM_CANDLES}개 필요합니다. 현재 ${candleCount}개입니다.`);
  if (!checks.freshness) blockers.push('최신 확정 캔들이 오래되었습니다. 새 캔들 데이터를 먼저 가져와야 합니다.');
  if (!checks.noGaps) blockers.push(`캔들 데이터에 ${gapCount}개의 시간 간격 누락이 있습니다.`);
  if (!checks.indicatorsComplete) blockers.push(`필수 지표 데이터 커버리지가 부족합니다. 현재 ${indicatorCoveragePct.toFixed(2)}%입니다.`);
  if (!checks.regimesComplete) blockers.push(`현재 레짐 분류기 버전의 시장 레짐 데이터가 전체 캔들에 필요합니다. 현재 ${regimeCoveragePct.toFixed(2)}%입니다. 레짐 재계산을 완료하세요.`);

  return {
    ready: blockers.length === 0,
    instrument,
    timeframe,
    candleCount,
    oldestCandleTime,
    latestCandleTime,
    latestObservedCandleTime,
    latestCandleCloseTime,
    researchDataEndTime,
    ageHours: ageHours === null ? null : Number(ageHours.toFixed(2)),
    gapCount,
    indicatorCoveragePct: Number(indicatorCoveragePct.toFixed(3)),
    regimeCoveragePct: Number(regimeCoveragePct.toFixed(3)),
    checks,
    blockers,
  };
}


export interface ResearchDatasetFingerprint {
  rowCount: number;
  fingerprint: string;
}

export async function getResearchDatasetFingerprint(
  sql: Database,
  instrument: string,
  timeframe: string,
  latestCandleTime: number,
): Promise<ResearchDatasetFingerprint> {
  const rows = await sql`
    SELECT
      COUNT(*)::int AS row_count,
      md5(COALESCE(
        string_agg(
          md5(jsonb_build_array(
            c.candle_time,
            c.open, c.high, c.low, c.close, c.volume,
            i.ema_20, i.ema_50, i.ema_200, i.rsi_14,
            i.macd, i.macd_signal, i.macd_histogram, i.atr_14,
            i.volume_sma_20, i.return_1, i.return_3, i.return_6, i.return_24,
            r.trend_regime, r.volatility_regime, r.confidence, r.reasons
          )::text),
          '' ORDER BY c.candle_time
        ),
        ''
      )) AS fingerprint
    FROM market_candles c
    LEFT JOIN candle_indicators i
      ON i.instrument = c.instrument
      AND i.timeframe = c.timeframe
      AND i.candle_time = c.candle_time
    LEFT JOIN market_regimes r
      ON r.instrument = c.instrument
      AND r.timeframe = c.timeframe
      AND r.candle_time = c.candle_time
      AND r.reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
    WHERE c.instrument = ${instrument}
      AND c.timeframe = ${timeframe}
      AND c.confirmed = TRUE
      AND c.candle_time <= ${latestCandleTime}
  `;

  return {
    rowCount: Number(rows[0]?.row_count ?? 0),
    fingerprint: String(rows[0]?.fingerprint ?? ''),
  };
}

export async function verifyResearchDatasetSnapshot(
  sql: Database,
  instrument: string,
  timeframe: string,
  snapshot: Record<string, unknown>,
): Promise<{ valid: boolean; reason: string | null }> {
  const latestCandleTime = Number(snapshot.latestCandleTime);
  const expectedCount = Number(snapshot.candleCount);
  const expectedFingerprint = String(snapshot.fingerprint ?? '');
  if (
    snapshot.fingerprintAlgorithm !== 'md5-row-jsonb-v1' ||
    !Number.isSafeInteger(latestCandleTime) ||
    latestCandleTime <= 0 ||
    !Number.isSafeInteger(expectedCount) ||
    expectedCount <= 0 ||
    !/^[a-f0-9]{32}$/.test(expectedFingerprint)
  ) {
    return { valid: false, reason: '연구 데이터 스냅샷 지문이 없거나 지원하지 않는 형식입니다. 새 연구 사이클을 생성해야 합니다.' };
  }

  const current = await getResearchDatasetFingerprint(
    sql,
    instrument,
    timeframe,
    latestCandleTime,
  );
  if (current.rowCount !== expectedCount) {
    return { valid: false, reason: `연구 데이터 행 수가 생성 당시와 다릅니다. 저장=${expectedCount}, 현재=${current.rowCount}` };
  }
  if (current.fingerprint !== expectedFingerprint) {
    return { valid: false, reason: '캔들·지표·시장 레짐 데이터가 연구 사이클 생성 이후 변경되었습니다. 기존 평가를 중단하고 새 데이터 스냅샷으로 연구 사이클을 생성해야 합니다.' };
  }
  return { valid: true, reason: null };
}
