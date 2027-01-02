# Research validation pipeline v2

## Why this version exists

The previous pipeline allowed TRAINING/VALIDATION to use a four-candle entry cooldown while WALK-FORWARD and final TEST silently used the backtest engine default. Final TEST also wrote a stale regime-classifier version, and cached evaluations could be reused without checking their configuration. Candidate status `PASSED` was assigned after VALIDATION, before the final holdout.

## Shared evaluation contract

All stages now use `lib/strategy-evaluation-config.ts`:

- Initial capital: 10,000
- Fee: 0.05%
- Slippage: 0.02%
- Entry cooldown: 4 full candles
- Target-regime entry filter: enabled
- Regime classifier: `ema-rsi-atr-v2-p75`
- Evaluation configuration version: `btc-strategy-evaluation-v2`

The existing gates are unchanged: minimum 30 trades, PF >= 1.2, max drawdown <= 25%, and positive total return for TRAIN/VALIDATION/TEST. WALK-FORWARD retains its four chronological folds, minimum 5 trades in at least three folds, at least three profitable folds, 30 total trades, PF >= 1.2, and drawdown <= 25%.

## Versioned regime data without a destructive schema migration

The `market_regimes.reasons` JSON array carries a `classifier-version:<version>` marker. The regime calculator writes it; readiness and all evaluation loaders require it. This keeps old regime rows distinguishable without altering the existing table schema.

Before creating a new cycle after deployment, recalculate the entire supported instrument/timeframe regime history with the current regime calculator. Readiness intentionally blocks new research until 100% of confirmed candles have current-version regime labels.

## Immutable dataset check

Cycle creation stores a deterministic MD5 fingerprint over the confirmed candle, indicator, and current-version regime values through the snapshot's latest candle. TRAINING/VALIDATION, WALK-FORWARD, and TEST recompute and compare that fingerprint before evaluating. Any changed row count or changed input value blocks the stage; it does not silently evaluate a different dataset.

## Candidate lifecycle

- `GENERATED`: not yet evaluated.
- `TESTING`: TRAINING and VALIDATION passed; awaiting WALK-FORWARD and final independent TEST.
- `REJECTED`: failed a required gate.
- `PASSED`: passed the current-version independent TEST.

The strategy selector only considers `PASSED` candidates with a current-version TEST evaluation that meets the unchanged thresholds. Existing historical evaluation rows are retained; cached results are reused only when their configuration version and regime version match.

## Holdout and learning safeguards

The final 20% remains excluded from candidate generation, training, validation, and WALK-FORWARD. TEST results remain final assessment only and are excluded from continuous research learning. A strategy that is modified after inspecting TEST must be assessed on a new untouched holdout in a new research cycle.

WALK-FORWARD currently means a fixed-strategy chronological four-fold stability check. It does not retrain or re-optimize strategy parameters in each fold; the API warning must continue to state this limitation.
