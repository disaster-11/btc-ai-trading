# Autonomous AI Research System

## Goal

Replace the fixed two-generation generator/evaluator loop with a bounded, resumable research loop. A single user action should run generation, deterministic TRAIN/VALIDATION evaluation, AI cohort diagnosis, and subsequent generation without requiring the user to copy candidate details between steps.

## Safety invariants

- Work only on `feature/autonomous-ai-research`; do not merge or deploy from this branch.
- Do not execute a research cycle or final TEST during development.
- Preserve all existing candidate, evaluation, and cycle records.
- Keep the independent TEST partition inaccessible to the AI diagnosis and generation prompts. The analysis endpoint reads candidate specifications and TRAIN/VALIDATION evaluation rows only; it must not query candle rows or TEST evaluation rows.
- Keep final TEST as an explicit, separate user-approved action after the research loop is frozen.
- Reuse the existing `ai_research_runs.research_config` JSONB field for versioned loop metadata and analysis snapshots where possible; avoid schema migrations unless the existing schema proves insufficient.

## Proposed bounded loop

1. GENERATE: create up to three candidates for the current generation.
2. EVALUATE: run the existing deterministic TRAIN then VALIDATION pipeline.
3. ANALYZE: send all candidates from the completed generation, their rules, rejection reasons, and available TRAIN/VALIDATION metrics to Gemini. Include rejected candidates, not only TRAIN passers.
4. GENERATE_NEXT: give the next generation the structured diagnosis plus a diverse parent pool selected from all evaluated candidates. Treat VALIDATION as a generalization diagnostic, not a parameter-optimization target.
5. Repeat until the configured generation ceiling, a well-defined stop condition, or the Gemini-call budget is reached.
6. Complete with a report and leave TEST untouched. The user explicitly starts TEST later.

## Initial operating limits

- Maximum generations: 5.
- Maximum candidates per generation: 3 (15 total).
- Maximum Gemini request attempts per research run: 10, with retries counted against the same budget.
- Keep each server request bounded and resumable; the browser may continue polling/stepping after one click, but a later visit must be able to resume from persisted state.
- Never automatically start a second research cycle.

## Diagnosis output

Persist a versioned JSON analysis per generation with:
- cohort summary and comparison of every candidate;
- failure reasons grouped by rule family / market regime where evidence permits;
- signs of overfitting (TRAIN-to-VALIDATION deterioration);
- promising mechanisms and weaknesses;
- next-generation hypotheses and controlled experiment directions;
- explicit uncertainty and sample-size warnings.

Do not let Gemini change deterministic pass/fail thresholds. Do not claim causality from small samples.

## Implementation sequence

1. Add the analysis stage and structured prompt/response validation.
2. Persist analysis snapshots in the run JSONB configuration with generation keys and request-budget accounting.
3. Feed the latest diagnosis and all evaluated candidates into next-generation generation.
4. Extend orchestration to a five-generation resumable state machine with lock/retry handling and clear stop reasons.
5. Update the research UI so one start action continues the loop and status displays the current analysis stage, generation, and budget.
6. Verify type/build checks and review the complete diff. Do not run the existing research cycle or final TEST.

## Open technical checks

- Confirm exact JSONB and status constraints from the live schema before relying on optional fields or adding new states.
- Confirm existing evaluation idempotency and batch behavior remain compatible with a longer loop.
- Ensure request-budget accounting is atomic under the existing run lock and that failed/retried provider requests are counted.
