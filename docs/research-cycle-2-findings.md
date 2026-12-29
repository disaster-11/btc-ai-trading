# Research cycle 2 findings and regime calibration proposal

## Verified production database findings

- Cycle 2 completed all 5 generations and evaluated 10 candidates.
- All 10 candidates failed TRAIN; no candidate reached VALIDATION or independent TEST.
- Gemini request log: 27 requests, 10 successful responses, 17 failed responses across the three configured models.
- The TRAIN window ended at 2023-05-29 UTC (60% chronological split).
- Current v1 regime counts in the TRAIN window:
  - UPTREND / HIGH: 1,112 candles
  - DOWNTREND / HIGH: 1,672 candles
  - SIDEWAYS / HIGH: 422 candles
  - UPTREND / NORMAL: 16,559 candles
  - DOWNTREND / NORMAL: 14,400 candles
  - SIDEWAYS / NORMAL: 12,979 candles

## Candidate evidence

- The two UPTREND / HIGH candidates each produced only one filtered TRAIN trade. Their unfiltered all-market backtests produced 146 and 64 trades respectively. This indicates the strict target-regime gate, not a broken backtest engine, is the immediate reason for their low sample counts.
- SIDEWAYS / HIGH candidates produced 8 and 6 filtered TRAIN trades, consistent with only 422 such candles in the entire TRAIN interval.
- The best full-market candidate was generation 5's UPTREND / NORMAL MACD momentum strategy: +3.74% return, PF 1.08, 327 trades. It still failed the PF >= 1.2 threshold.
- No threshold was relaxed and no failed candidate was promoted.

## Code change prepared on a non-production branch

Branch: `research/regime-volatility-calibration`

- Replaced the volatility label rule from “current ATR percentage > 1.5 × mean of prior 100 candles” to “current ATR percentage >= 75th percentile of the prior 100 valid ATR percentages.”
- The current candle is excluded from the reference window, so the classifier does not use future information.
- Added a shared classifier version constant: `ema-rsi-atr-v2-p75`.
- Evaluation metadata now records the exact shared classifier version rather than a hard-coded v1 string.

## Required validation before use

1. Run deterministic distribution checks for the new classifier on historical candles, including all six trend/volatility combinations and TRAIN/VALIDATION/TEST windows.
2. Confirm regime labels are timestamp-aligned and no future candles are used.
3. Recalculate market regimes only after approval; this updates the shared `market_regimes` table and therefore affects future research cycles.
4. Start a fresh research cycle with a new immutable data snapshot. Do not rerun or rewrite cycle 2 results.
5. Keep the existing TRAIN/VALIDATION/independent TEST gates unchanged. Insufficient samples remain failures/inconclusive, never automatic passes.

## Safety

- No production database rows were modified.
- No historical candidate or evaluation records were changed.
- No Gemini requests were made while preparing this change.
- No preview or production deployment was started.
- Real trading remains disabled.
