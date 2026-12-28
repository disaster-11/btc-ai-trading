import { getDatabase } from './db';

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
  latestCandleCloseTime: number | null;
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

  const rows = await sql`
    WITH candle_rows AS (
      SELECT
        candle_time,
        LAG(candle_time) OVER (ORDER BY candle_time) AS previous_time
      FROM market_candles
      WHERE instrument = ${instrument}
        AND timeframe = ${timeframe}
        AND confirmed = TRUE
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
      WHERE c.instrument = ${instrument}
        AND c.timeframe = ${timeframe}
        AND c.confirmed = TRUE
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
  const latestCandleCloseTime = latestCandleTime === null ? null : latestCandleTime + intervalMs;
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
    regimesComplete: regimeCoveragePct >= MINIMUM_COVERAGE * 100,
  };

  const blockers: string[] = [];
  if (!checks.minimumHistory) blockers.push(`확정 캔들이 최소 ${MINIMUM_CANDLES}개 필요합니다. 현재 ${candleCount}개입니다.`);
  if (!checks.freshness) blockers.push('최신 확정 캔들이 오래되었습니다. 새 캔들 데이터를 먼저 가져와야 합니다.');
  if (!checks.noGaps) blockers.push(`캔들 데이터에 ${gapCount}개의 시간 간격 누락이 있습니다.`);
  if (!checks.indicatorsComplete) blockers.push(`필수 지표 데이터 커버리지가 부족합니다. 현재 ${indicatorCoveragePct.toFixed(2)}%입니다.`);
  if (!checks.regimesComplete) blockers.push(`시장 레짐 데이터 커버리지가 부족합니다. 현재 ${regimeCoveragePct.toFixed(2)}%입니다.`);

  return {
    ready: blockers.length === 0,
    instrument,
    timeframe,
    candleCount,
    oldestCandleTime,
    latestCandleTime,
    latestCandleCloseTime,
    ageHours: ageHours === null ? null : Number(ageHours.toFixed(2)),
    gapCount,
    indicatorCoveragePct: Number(indicatorCoveragePct.toFixed(3)),
    regimeCoveragePct: Number(regimeCoveragePct.toFixed(3)),
    checks,
    blockers,
  };
}
