# AI Research Lab v2: Regime-Aware Research Plan

## Current verified baseline

- Research cycle 3 is complete (5 generations, 11 candidates).
- One candidate passed TRAIN and VALIDATION; no candidate passed the independent TEST.
- Candidate 19: TRAIN +5.27% / PF 1.76 / 60 trades; VALIDATION +3.27% / PF 1.88 / 35 trades; TEST -0.0017% / PF 0.999 / 26 trades.
- BTC-USDT 1H candle history currently contains 78,353 confirmed rows, from 2018-01-11 through 2026-12-20 UTC.
- The market_regimes table contains UPTREND, DOWNTREND, and SIDEWAYS labels with HIGH/NORMAL volatility labels.
- The existing strategy evaluator still evaluates strategies over the full time series. Aggregate regime counts are context, not proof of a strategy's performance inside a specific regime.

## Non-negotiable safeguards

1. Never select a strategy unless its independent TEST evaluation passes all selection thresholds.
2. Do not alter or overwrite existing cycle 3 candidates or evaluation rows.
3. Do not reuse the already inspected TEST interval as a fresh holdout after tuning against it.
4. Do not call Gemini or start a research run during deployment or status checks.
5. Keep real trading disabled. This system remains research and decision support only.
6. Keep API/provider use on the user's existing free-tier-only configuration.

## Target research architecture

1. **Data quality and freshness**
   - Track candle count, last confirmed candle, missing intervals, and indicator coverage.
   - Refresh market data before creating a new cycle; fail closed if stale or incomplete.

2. **Regime classification**
   - Use the existing deterministic trend and volatility labels.
   - Persist the classification method/version and thresholds with each cycle.
   - Keep regime labels aligned to candle timestamps; never infer future labels.

3. **Regime-specific strategy hypotheses**
   - Explore UPTREND, DOWNTREND, SIDEWAYS and volatility overlays.
   - Record a target regime as explicit strategy metadata, separate from free-form prose.
   - Diversify hypotheses rather than generating near-duplicate parameter tweaks.

4. **Regime-aware backtesting**
   - Keep full chronological candles for position management.
   - Gate new entries by the target regime while allowing existing positions to exit normally.
   - Report both target-regime and all-market results; include exposure and trade counts.
   - Do not call a strategy regime-specialized until this evaluation is implemented and tested.

5. **Robust validation**
   - TRAIN / VALIDATION for candidate development.
   - Walk-forward folds for stability and parameter sensitivity.
   - One untouched final holdout for independent TEST only after the strategy is frozen.
   - Require sufficient trade counts per fold and regime; insufficient samples are inconclusive, not passes.

6. **Strategy library and monitoring**
   - Store passing strategies with regime, version, dataset window, and evaluation config.
   - Compare live/current regime to the library; if no validated match exists, return NO_MATCH.
   - Monitor paper performance before any future consideration of live use.

## Delivery sequence

- Phase A: truthful TEST reporting and safe selection gates (this PR).
- Phase B: data freshness/coverage checks and versioned regime metadata.
- Phase C: regime-aware backtest engine and per-regime metrics.
- Phase D: walk-forward validation and new untouched holdout design.
- Phase E: regime strategy library and monitoring dashboard.

A phase is not complete merely because a Gemini response says it is. Each phase requires deterministic tests and database-level verification.
