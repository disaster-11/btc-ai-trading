/**
 * Immutable research-protocol metadata.
 *
 * A cycle records the protocol that produced its candidates so results from
 * different generators, datasets, and evaluators are never compared blindly.
 * The historical 20% holdout is retained for retrospective diagnostics only;
 * it is not a clean independent test after repeated research iterations.
 */
export const RESEARCH_PROTOCOL_VERSION = 'btc-research-protocol-v1';

export const GENERATION_PROMPT_VERSION = 13;
export const RESEARCH_GENERATION_COUNT = 6;
export const RESEARCH_CANDIDATES_PER_GENERATION = 6;
export const RESEARCH_CANDIDATE_BUDGET =
  RESEARCH_GENERATION_COUNT * RESEARCH_CANDIDATES_PER_GENERATION;

export const RESEARCH_DATA_SPLIT = {
  trainingRatio: 0.55,
  validationRatio: 0.25,
  historicalHoldoutRatio: 0.2,
} as const;

export const RESEARCH_WALK_FORWARD = {
  method: 'FIXED_STRATEGY_CHRONOLOGICAL_FOLDS_V2',
  folds: 4,
  developmentRatio: 0.8,
  reoptimizesParametersPerFold: false,
} as const;

export function getChronologicalSplitBoundaries(totalCandles: number) {
  if (!Number.isSafeInteger(totalCandles) || totalCandles < 1) {
    throw new Error('총 캔들 수는 양의 정수여야 합니다.');
  }
  const trainEnd = Math.floor(totalCandles * RESEARCH_DATA_SPLIT.trainingRatio);
  const validationEnd = Math.floor(
    totalCandles * (RESEARCH_DATA_SPLIT.trainingRatio + RESEARCH_DATA_SPLIT.validationRatio),
  );
  return {
    trainStart: 0,
    trainEnd,
    validationStart: trainEnd,
    validationEnd,
    historicalHoldoutStart: validationEnd,
    historicalHoldoutEnd: totalCandles,
  };
}

export const RESEARCH_TEST_POLICY = {
  mode: 'FUTURE_LOCKBOX_ONLY',
  eligibleAtCycleCreation: false,
  historicalHoldoutDisposition: 'RETROSPECTIVE_DIAGNOSTIC_ONLY',
} as const;

export function createResearchProtocolManifest(input: {
  createdAt: string;
  codeRevision: string | null;
}) {
  return {
    version: RESEARCH_PROTOCOL_VERSION,
    createdAt: input.createdAt,
    codeRevision: input.codeRevision,
    generation: {
      method: 'GEMINI_PRIMARY',
      promptVersion: GENERATION_PROMPT_VERSION,
      generations: RESEARCH_GENERATION_COUNT,
      candidatesPerGeneration: RESEARCH_CANDIDATES_PER_GENERATION,
      totalCandidateBudget: RESEARCH_CANDIDATE_BUDGET,
    },
    dataSplit: RESEARCH_DATA_SPLIT,
    walkForward: RESEARCH_WALK_FORWARD,
    independentTestEligible: RESEARCH_TEST_POLICY.eligibleAtCycleCreation,
    independentTest: RESEARCH_TEST_POLICY,
    invariant: {
      testResultsMayEnterGenerationContext: false,
      testResultsMayEnterContinuousLearning: false,
      evaluationThresholdsMayBeLoweredAutomatically: false,
      liveTradingEnabled: false,
    },
  };
}
