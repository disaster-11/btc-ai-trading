
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '../../../../lib/db';
import { extractGeminiFinalText, requestGeminiWithFallback } from '../../../../lib/gemini-provider';
import {
  STRATEGY_SPEC_VERSION,
  validateStrategySpec,
  type StrategySpec,
} from '../../../../lib/strategy-spec';
import { GENERATION_PROMPT_VERSION } from '../../../../lib/research-protocol';
import {
  REGIME_CLASSIFIER_MARKER,
  STRATEGY_EVALUATION_THRESHOLDS,
} from '../../../../lib/strategy-evaluation-config';
import {
  isResearchAuthorized,
  unauthorizedResearchResponse,
} from '../../../../lib/research-auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const MAX_CANDIDATES = 48;
const MAX_GENERATION = 6;

type ResearchCycle = {
  id: string;
  cycle_name: string;
  instrument: string;
  timeframe: string;
  status: string;
  research_config: Record<string, unknown>;
  total_candidates: number;
};

type ParentCandidate = {
  id: string;
  strategy_name: string;
  strategy_type: string;
  hypothesis: string | null;
  parameters: Record<string, unknown>;
  entry_rules: Record<string, unknown>;
  exit_rules: Record<string, unknown>;
  train_metrics: Record<string, unknown>;
  train_passed: boolean;
  validation_metrics: Record<string, unknown>;
  validation_passed: boolean;
  validation_rejection_reason: string | null;
  rejection_reason: string | null;
};

type GeneratedItem = {
  parentIndex?: unknown;
  strategy?: unknown;
};

function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
) {
  return NextResponse.json(data, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractJson(text: string): string | null {
  const cleaned = text
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    JSON.parse(cleaned);
    return cleaned;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');

    if (start < 0 || end <= start) return null;

    const candidate = cleaned.slice(start, end + 1);

    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      return null;
    }
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (isRecord(value)) {
    const keys = Object.keys(value).sort();

    return `{${keys.map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

function normalizeEntryStructure(value: unknown): unknown {
  if (Array.isArray(value)) {
    const normalized = value.map(normalizeEntryStructure);
    // Conditions inside ALL/ANY groups are order-independent.
    return normalized.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
  }
  if (!isRecord(value)) return value;
  if (value.type === 'NUMBER') return { type: 'NUMBER' };

  // The indicator pipeline defines macd_histogram as macd - macd_signal.
  // Treat comparisons against numeric zero as the equivalent MACD relation,
  // so a model cannot bypass duplicate detection by switching between these
  // two representations (e.g. macd_histogram > 0 vs macd > macd_signal).
  const left = isRecord(value.left) ? value.left : null;
  const right = isRecord(value.right) ? value.right : null;
  const isHistogram = (operand: Record<string, unknown> | null) =>
    operand?.type === 'FIELD' && operand.value === 'macd_histogram';
  const isZero = (operand: Record<string, unknown> | null) =>
    operand?.type === 'NUMBER' && operand.value === 0;
  const reverseOperator: Record<string, string> = {
    GT: 'LT',
    GTE: 'LTE',
    LT: 'GT',
    LTE: 'GTE',
    CROSS_ABOVE: 'CROSS_BELOW',
    CROSS_BELOW: 'CROSS_ABOVE',
  };

  if (isHistogram(left) && isZero(right) &&
      ['GT', 'GTE', 'LT', 'LTE', 'EQ', 'CROSS_ABOVE', 'CROSS_BELOW'].includes(String(value.operator))) {
    return Object.fromEntries(
      Object.entries({
        ...value,
        left: { type: 'FIELD', value: 'macd' },
        right: { type: 'FIELD', value: 'macd_signal' },
      })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, normalizeEntryStructure(child)]),
    );
  }

  if (isZero(left) && isHistogram(right) &&
      (String(value.operator) === 'EQ' || Object.prototype.hasOwnProperty.call(reverseOperator, String(value.operator)))) {
    return Object.fromEntries(
      Object.entries({
        ...value,
        left: { type: 'FIELD', value: 'macd' },
        right: { type: 'FIELD', value: 'macd_signal' },
        operator: String(value.operator) === 'EQ' ? 'EQ' : reverseOperator[String(value.operator)],
      })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, normalizeEntryStructure(child)]),
    );
  }

  const normalized = Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, normalizeEntryStructure(child)]),
  );

  // Comparison direction is syntactic, not semantic: A > B is equivalent
  // to B < A, and CROSS_ABOVE reverses to CROSS_BELOW when operands swap.
  if (isRecord(normalized.left) && isRecord(normalized.right)) {
    const operator = String(normalized.operator);
    const symmetric = operator === 'EQ';
    const reversible = Object.prototype.hasOwnProperty.call(reverseOperator, operator);
    const shouldSwap = stableStringify(normalized.left)
      .localeCompare(stableStringify(normalized.right)) > 0;

    if (shouldSwap && (symmetric || reversible)) {
      return {
        ...normalized,
        left: normalized.right,
        right: normalized.left,
        ...(symmetric ? {} : { operator: reverseOperator[operator] }),
      };
    }
  }

  return normalized;
}

function strategyFingerprint(strategy: {
  direction: unknown;
  targetRegime?: unknown;
  entry: unknown;
}): string {
  // A research hypothesis is defined by its market regime, trade direction,
  // and entry mechanism. Numeric thresholds are already normalized away by
  // normalizeEntryStructure; exit/risk parameter changes must not disguise an
  // otherwise identical entry hypothesis as a new strategy.
  return stableStringify({
    direction: strategy.direction,
    targetRegime: strategy.targetRegime ?? null,
    entry: normalizeEntryStructure(strategy.entry),
  });
}

function compactMetrics(metrics: Record<string, unknown>): Record<string, unknown> {
  const allowedKeys = [
    'totalReturnPct',
    'maxDrawdownPct',
    'winRate',
    'profitFactor',
    'totalTrades',
    'totalFees',
    'slippageCost',
  ] as const;

  const compact: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    const value = metrics[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      compact[key] = value;
    }
  }
  return compact;
}

function buildRegimeFailureDiagnostics(
  existingRows: Array<Record<string, unknown>>,
  researchHistory: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const profilesByName = new Map<string, Record<string, unknown>>();
  for (const row of existingRows) {
    const name = String(row.strategy_name ?? '');
    if (!profilesByName.has(name)) profilesByName.set(name, row);
  }

  const regimes = [
    ['UPTREND', 'HIGH'],
    ['UPTREND', 'NORMAL'],
    ['DOWNTREND', 'HIGH'],
    ['DOWNTREND', 'NORMAL'],
    ['SIDEWAYS', 'HIGH'],
    ['SIDEWAYS', 'NORMAL'],
  ] as const;

  return regimes.map(([trend, volatility]) => {
    const rows = researchHistory.filter((item) => {
      const target = isRecord(item.targetRegime) ? item.targetRegime : {};
      return target.trend === trend && target.volatility === volatility;
    });

    const categories: Record<string, number> = {};
    const evaluated = rows.map((item) => {
      const train = isRecord(item.trainMetrics) ? item.trainMetrics : {};
      const pf = Number(train.profitFactor);
      const result = Number(train.totalReturnPct);
      const trades = Number(train.totalTrades);
      const drawdown = Number(train.maxDrawdownPct);
      const trainPassed = item.trainPassed === true;
      const validationPassed = item.validationPassed === true;
      let category = 'TRAIN_REJECTION_UNCLASSIFIED';

      if (trainPassed && validationPassed) {
        category = 'PASSED_TRAIN_AND_VALIDATION';
      } else if (trainPassed && item.validationPassed === false) {
        category = 'VALIDATION_GENERALIZATION_FAILURE';
      } else if (!trainPassed && Number.isFinite(trades) && trades < STRATEGY_EVALUATION_THRESHOLDS.minimumTrades) {
        category = 'INSUFFICIENT_TRADE_SAMPLE';
      } else if (!trainPassed && Number.isFinite(pf) && pf < 1) {
        category = 'NEGATIVE_EXPECTANCY';
      } else if (!trainPassed && Number.isFinite(pf) && pf < STRATEGY_EVALUATION_THRESHOLDS.minimumProfitFactor) {
        category = 'PROFIT_FACTOR_BELOW_THRESHOLD';
      } else if (!trainPassed && Number.isFinite(result) && result <= STRATEGY_EVALUATION_THRESHOLDS.minimumReturnPctExclusive) {
        category = 'NON_POSITIVE_RETURN';
      } else if (!trainPassed && Number.isFinite(drawdown) && drawdown > STRATEGY_EVALUATION_THRESHOLDS.maximumDrawdownPct) {
        category = 'DRAWDOWN_ABOVE_THRESHOLD';
      }

      categories[category] = (categories[category] ?? 0) + 1;
      const profile = profilesByName.get(String(item.strategyName ?? ''));
      return {
        strategyName: String(item.strategyName ?? ''),
        strategyType: String(item.strategyType ?? ''),
        category,
        trainMetrics: {
          profitFactor: Number.isFinite(pf) ? pf : null,
          totalReturnPct: Number.isFinite(result) ? result : null,
          totalTrades: Number.isFinite(trades) ? trades : null,
          maxDrawdownPct: Number.isFinite(drawdown) ? drawdown : null,
        },
        validationPassed: typeof item.validationPassed === 'boolean' ? item.validationPassed : null,
        trainRejectionReason: typeof item.trainRejectionReason === 'string'
          ? item.trainRejectionReason.slice(0, 180)
          : null,
        validationRejectionReason: typeof item.validationRejectionReason === 'string'
          ? item.validationRejectionReason.slice(0, 180)
          : null,
        entryMechanism: profile && isRecord(profile.entry_rules)
          ? normalizeEntryStructure(profile.entry_rules)
          : null,
      };
    });

    const failedExamples = evaluated
      .filter((item) => item.category !== 'PASSED_TRAIN_AND_VALIDATION')
      .sort((a, b) => {
        const aPf = Number(a.trainMetrics.profitFactor);
        const bPf = Number(b.trainMetrics.profitFactor);
        return (Number.isFinite(bPf) ? bPf : -Infinity) - (Number.isFinite(aPf) ? aPf : -Infinity);
      })
      .slice(0, 4);

    return {
      targetRegime: { trend, volatility },
      evaluatedCandidateCount: rows.length,
      trainPassedCount: rows.filter((item) => item.trainPassed === true).length,
      validationPassedCount: rows.filter((item) =>
        item.trainPassed === true && item.validationPassed === true
      ).length,
      failureCategories: categories,
      failedExamples,
    };
  });
}

const REGIME_TARGET_SCHEDULE = [
  { trend: 'UPTREND', volatility: 'HIGH' },
  { trend: 'DOWNTREND', volatility: 'NORMAL' },
  { trend: 'SIDEWAYS', volatility: 'HIGH' },
  { trend: 'UPTREND', volatility: 'NORMAL' },
  { trend: 'DOWNTREND', volatility: 'HIGH' },
  { trend: 'SIDEWAYS', volatility: 'NORMAL' },
] as const;

function getGenerationRegimeTargets(generation: number, candidateCount: number) {
  const offset = (generation - 1) * candidateCount;
  return Array.from({ length: candidateCount }, (_, index) =>
    REGIME_TARGET_SCHEDULE[(offset + index) % REGIME_TARGET_SCHEDULE.length],
  );
}

function buildSystemInstruction(
  timeframe: string,
  candidateCount: number,
  generation: number,
  expectedRegimeTargets: Array<{ trend: string; volatility: string }>,
  parents: ParentCandidate[],
  existingRows: Array<Record<string, unknown>>,
  reviewGuidance: string[],
  marketRegimeDistribution: Array<Record<string, unknown>>,
  researchHistory: Array<Record<string, unknown>>,
): string {
  const existingRegimeTargets = existingRows.map((row) => {
    const parameters = isRecord(row.parameters) ? row.parameters : {};
    return isRecord(parameters.targetRegime) ? parameters.targetRegime : null;
  }).filter((item) => item !== null);

  const existingStrategyProfiles = existingRows.map((row) => {
    const parameters = isRecord(row.parameters) ? row.parameters : {};
    const targetRegime = isRecord(parameters.targetRegime) ? parameters.targetRegime : null;
    return {
      strategyName: String(row.strategy_name ?? ''),
      strategyType: String(row.strategy_type ?? ''),
      hypothesis: typeof row.hypothesis === 'string' ? row.hypothesis.slice(0, 300) : null,
      direction: String(parameters.direction ?? ''),
      targetRegime,
      entry: isRecord(row.entry_rules) ? normalizeEntryStructure(row.entry_rules) : {},
    };
  });

  const baseRules = `
너는 BTC-USDT 자동매매 전략을 연구하는 퀀트 전략 연구 AI다.

반드시 다음 규칙을 지켜라.

1. 출력은 JSON 객체 하나만 반환한다.
2. 마크다운이나 코드 블록을 JSON 바깥에 추가하지 않는다.
3. 전략은 정확히 ${candidateCount}개 생성한다.
4. 모든 전략의 instrument는 "BTC-USDT"다.
5. 모든 전략의 timeframe은 "${timeframe}"이다.
6. specVersion은 숫자 1이다.
7. direction은 LONG_ONLY, SHORT_ONLY, BOTH 중 하나다.
8. strategyType은 TREND_FOLLOWING, MOMENTUM, MEAN_REVERSION,
   VOLATILITY, VOLUME, PRICE_ACTION, HYBRID 중 하나다.
9. 필드 허용 목록:
   open, high, low, close, volume,
   ema_20, ema_50, ema_200,
   rsi_14, macd, macd_signal, macd_histogram,
   atr_14, volume_sma_20,
   return_1, return_3, return_6, return_24
10. 연산자 허용 목록:
    GT, GTE, LT, LTE, EQ, CROSS_ABOVE, CROSS_BELOW
11. 조건 그룹 logic은 ALL 또는 ANY다.
12. 각 조건 그룹의 conditions는 1~20개다.
13. LONG_ONLY는 entry.long만 사용한다.
14. SHORT_ONLY는 entry.short만 사용한다.
15. BOTH는 entry.long과 entry.short를 모두 사용한다.
16. 손절과 익절 비율은 0.001~0.2다.
17. maxHoldingBars는 1~1000 정수다.
18. positionSizePct는 1~100이다.
19. 미래 데이터나 미래 봉을 참조하지 않는다.
20. 과거 수익이나 승률을 검증한 것처럼 주장하지 않는다.
21. 전략은 연구 후보이며 실제 주문을 실행하지 않는다.
22. 기존 전략과 사실상 동일한 규칙을 이름만 바꿔 만들지 않는다.
23. 모든 후보는 targetRegime을 반드시 명시한다.
24. trend는 UPTREND, DOWNTREND, SIDEWAYS 중 하나를 선택한다.
25. volatility는 HIGH, NORMAL 중 하나를 선택한다.
26. 목표 레짐이 아닌 구간에서는 신규 진입하지 않으며, 보유 중인 포지션은 정상적으로 청산한다.
27. 같은 세대의 후보들은 가능한 한 서로 다른 trend 레짐을 선택한다.
28. 이전 세대에서 이미 충분히 탐색한 레짐보다 아직 탐색하지 않은 UPTREND, DOWNTREND, SIDEWAYS를 우선한다.
29. volatility는 HIGH와 NORMAL을 모두 탐색하되, 근거 없이 HIGH만 반복하지 않는다.
30. 모든 진입 조건의 left와 right는 반드시 피연산자 객체여야 한다.
31. 피연산자의 type은 "FIELD" 또는 "NUMBER" 두 값만 허용한다. "INDICATOR", "VALUE", "CONSTANT", "PERCENT" 등 다른 type을 절대 사용하지 않는다.
32. FIELD 피연산자는 {"type":"FIELD","value":"close"}처럼 허용 필드 목록 중 하나를 value로 사용한다.
33. NUMBER 피연산자는 {"type":"NUMBER","value":50}처럼 value에 따옴표 없는 JSON 숫자를 사용한다.
34. 비교 기준이 숫자 임계값이면 반드시 NUMBER를 사용하고, 지표나 가격 필드끼리 비교할 때만 FIELD를 사용한다.
35. 각 조건은 {"left":{"type":"FIELD","value":"rsi_14"},"operator":"LT","right":{"type":"NUMBER","value":30}} 형식을 따른다.

실제 과거 데이터에서 계산된 시장 레짐 분포(각 레짐의 빈도와 분류 신뢰도):
${JSON.stringify(marketRegimeDistribution)}
이 분포는 시장 구조를 설명하는 정보이며, 개별 전략의 수익성 증거로 해석하지 않는다.

최근 연구 사이클에서 사용된 목표 레짐:
${JSON.stringify(existingRegimeTargets)}

최근 연구 사이클에서 생성된 전략의 유형·방향·진입 메커니즘(숫자 임계값은 정규화됨):
${JSON.stringify(existingStrategyProfiles)}

이전 세대 Gemini 리뷰 지침:
${JSON.stringify(reviewGuidance)}

전체 세대 후보의 실제 평가 이력(레짐별 TRAIN/VALIDATION 결과):
${JSON.stringify(researchHistory)}

평가 이력을 해석할 때 반드시 지킬 원칙:
- TRAIN 통과는 VALIDATION 통과를 의미하지 않는다.
- 한 레짐에서 성공한 전략을 다른 레짐의 성공 근거로 일반화하지 않는다.
- VALIDATION 통과 후보가 없는 레짐은 아직 전략을 확보하지 못한 공백으로 취급한다.
- 실패한 레짐은 숫자만 미세 조정하지 말고 진입 논리 또는 전략 유형을 바꿔 새로운 가설을 제시한다.
- 이미 검증된 UPTREND/HIGH 전략을 다른 레짐에 억지로 복제하지 말고, 각 목표 레짐의 과거 실패 원인을 직접 반영한다.
- 모든 레짐을 계속 탐색하되, 검증되지 않은 레짐을 성공한 것처럼 보고하지 않는다.
- 독립 TEST 결과는 후보 생성, 프롬프트, 파라미터 선택, 세대 리뷰에 절대 포함하거나 사용하지 않는다. TEST는 최종 잠금 평가이며 연구 방향을 조정하는 피드백 데이터가 아니다.
- 같은 목표 레짐의 후보라도 전략 유형과 진입 메커니즘을 분리한다. 동일 레짐에서 이전 세대에 사용한 strategyType을 가능한 한 재사용하지 않는다. 단, 다른 유형이 해당 레짐에 부적합하다면 억지로 유형을 바꾸지 말고 진입 메커니즘과 시장 가설을 실질적으로 다르게 만든다.
- 기존 전략과의 중복은 이름이나 strategyType 라벨이 아니라 targetRegime, direction, entry 조건의 구조로 판단한다. RSI·가격·거래량 등 숫자 임계값, stop-loss/take-profit, 보유 기간, 전략 이름, strategyType 라벨만 바꾼 후보는 새 진입 가설로 간주하지 않는다.
- 각 레짐별로 기존에 실패한 전략 유형과 진입 구조를 명시적으로 피하고, 아직 시도하지 않은 합리적인 접근을 우선한다.
- 여섯 후보의 전략 유형은 가능한 한 서로 다르게 배치한다. 같은 유형을 반복해야 한다면 서로 다른 시장 가설과 진입·청산 메커니즘을 명시한다.
- UPTREND/HIGH에서는 단순 EMA·MACD·RSI·거래량 돌파 조합만 반복하지 말고, 추세 지속, 돌파 후 눌림목, 변동성 확장 후 재진입 등 서로 다른 가설을 탐색한다.
- DOWNTREND에서는 SHORT_ONLY를 우선 검토하고, 하락 추세 지속과 반등 실패를 구분한다. 단순히 상승 전략의 방향만 뒤집은 복제는 금지한다.
- SIDEWAYS에서는 추세 추종·모멘텀 돌파를 기본값으로 사용하지 않는다. 범위 경계 반전, 평균 회귀, 변동성 수축 후 확인 진입 등 횡보장 구조에 맞는 가설을 우선한다.
- 각 후보의 hypothesis에는 목표 레짐에서 해당 진입 메커니즘이 유효할 것으로 보는 시장 미시구조상의 이유와 무효화 조건을 함께 적는다.
- 조건을 많이 추가해 과거 데이터에 맞추지 않는다. 후보당 핵심 진입 조건은 간결하게 유지하고, 신호의 독립적인 근거가 없는 지표 중복을 피한다.
- 모든 후보는 목표 레짐에 맞는 독립적인 가설을 가져야 한다. 특정 레짐에서 과거 후보가 모두 실패했다면 기존 전략을 단순 변형하지 말고 시장 구조에 기반한 다른 전략군을 탐색한다.
- 연구 후보 수량을 채우기 위해 무의미한 조건이나 거래 빈도가 지나치게 낮은 전략을 만들지 않는다. 거래 빈도는 시장 구조에 맞는 독립적인 진입 메커니즘으로 개선하되, 단순히 거래 표본 30회를 맞추려고 RSI·가격·거래량 임계값을 낮추거나 조건을 제거하지 않는다.
- 이전 후보와 entry의 필드·연산자·조건 그룹 구조가 같고 숫자 임계값만 다른 후보는 새 전략으로 간주하지 않는다. 같은 레짐에서는 서로 다른 진입 원리(예: 추세 지속, 눌림목 회복, 실패 돌파, 범위 경계 반전)를 사용한다.
- MACD histogram은 MACD와 MACD signal의 차이다. 따라서 macd_histogram > 0과 macd > macd_signal처럼 수학적으로 동등한 진입 신호를 다른 표기로 제출하지 않는다. 기존 후보와 동등한 신호라면 새로운 진입 가설을 설계한다.
- 동일 레짐에서 이미 시도한 진입 구조는 임계값 숫자만 바꿔 재제출하지 않는다. 과거 결과가 동일하거나 거의 동일하게 반복된 구조는 탐색에서 제외한다.
- 거래 표본 부족과 PF/수익률 실패를 구분한다. 표본 부족 후보는 조건을 무작정 완화하지 말고, 해당 레짐에서 더 자주 발생하는 별도 시장 이벤트를 가설로 제시한다.

이번 세대에서 후보별로 반드시 적용할 목표 레짐:
${JSON.stringify(expectedRegimeTargets.map((target, index) => ({ candidateIndex: index + 1, targetRegime: target })))}

후보 배열의 각 항목은 candidateIndex 순서에 맞는 targetRegime을 정확히 사용해야 한다. 다른 레짐으로 바꾸거나 ANY를 사용하지 않는다.

각 전략은 다음 구조를 정확히 따른다.

{
  "specVersion": 1,
  "name": "전략 이름",
  "description": "전략 설명",
  "instrument": "BTC-USDT",
  "timeframe": "${timeframe}",
  "direction": "LONG_ONLY",
  "strategyType": "TREND_FOLLOWING",
  "hypothesis": "전략 가설",
  "targetRegime": {"trend": "UPTREND", "volatility": "NORMAL"},
  "entry": {
    "long": {
      "logic": "ALL",
      "conditions": [
        {
          "left": {"type": "FIELD", "value": "close"},
          "operator": "GT",
          "right": {"type": "FIELD", "value": "ema_20"}
        }
      ]
    }
  },
  "exit": {
    "stopLossPct": 0.02,
    "takeProfitPct": 0.04,
    "exitOnOppositeSignal": true,
    "maxHoldingBars": 48
  },
  "risk": {
    "positionSizePct": 10
  }
}
`;

  if (generation === 1) {
    return `
${baseRules}

현재는 1세대다.
서로 다른 시장 원리와 진입 논리를 가진 신규 전략 ${candidateCount}개를 생성한다.
추세 추종, 모멘텀, 평균 회귀, 변동성, 거래량, 가격 행동 등을 다양하게 활용한다.

출력 형식:
{
  "candidates": [
    전략 객체
  ]
}
`;
  }

  const hasPassingParents = parents.some((parent) => parent.train_passed && parent.validation_passed);

  if (!hasPassingParents) {
    return `
${baseRules}

현재는 ${generation}세대다. 이전 세대에는 TRAIN과 VALIDATION을 모두 통과한 전략이 없다.
아래 전략들은 개선의 직접적인 부모가 아니라 실패 원인을 분석하기 위한 참고 사례다.

새로운 탐색 원칙:
1. 실패한 전략의 규칙을 그대로 복제하거나 이름만 바꾸지 않는다.
2. 각 실패 사유와 TRAIN 지표를 분석해 무엇이 작동하지 않았는지 가설을 세운다.
3. 실패한 접근과 다른 시장 원리, 지표 조합 또는 진입 구조를 사용해 새로운 전략을 설계한다.
4. 후보끼리 서로 다른 전략 유형이나 진입 논리를 사용해 탐색 범위를 넓힌다.
5. 과도한 조건 추가와 지나친 파라미터 최적화를 피한다.
6. 이전 세대의 후보는 실패 원인 분석용 참고 자료다. TRAIN과 VALIDATION을 모두 통과한 부모가 없으므로 parentIndex는 생략하고 독립적인 신규 가설을 만든다.
7. TRAIN만 통과하고 VALIDATION에서 탈락한 후보는 성공 부모로 취급하지 않는다. 해당 진입 구조를 숫자만 바꿔 반복하지 말고 다른 시장 가설을 탐색한다.
8. TRAIN 결과는 과거 데이터의 참고 정보일 뿐 미래 성과를 보장하지 않는다.
9. 독립 TEST 결과는 제공되지 않으며 추측하거나 후보 생성에 사용해서는 안 된다. VALIDATION 결과는 일반화 여부 판단과 실패 원인 분류에만 사용하고, 해당 구간에 맞춘 임계값 최적화는 하지 않는다.
10. 모든 후보는 현재 연구의 동일한 instrument와 timeframe을 사용한다.

이전 세대 실패 사례:
${JSON.stringify(parents.map((parent, index) => ({
    parentIndex: index + 1,
    strategyName: parent.strategy_name,
    strategyType: parent.strategy_type,
    hypothesis: parent.hypothesis?.slice(0, 500) ?? null,
    entry: parent.entry_rules,
    exit: parent.exit_rules,
    trainMetrics: compactMetrics(parent.train_metrics),
    validationMetrics: compactMetrics(parent.validation_metrics),
    validationPassed: parent.validation_passed,
    validationRejectionReason: parent.validation_rejection_reason?.slice(0, 500) ?? null,
    rejectionReason: parent.rejection_reason?.slice(0, 500) ?? null,
  })))}

출력 형식:
{
  "candidates": [
    전략 객체
  ]
}
`;
  }

  return `
${baseRules}

현재는 ${generation}세대다.

아래 부모 전략과 TRAIN 평가 결과를 참고해 개선 전략을 생성한다.

개선 원칙:
1. 부모 전략은 후보의 targetRegime과 trend 및 volatility가 모두 일치할 때만 개선의 기반으로 사용할 수 있다.
2. 출력의 parentIndex는 아래 부모 목록 중 같은 targetRegime에서 TRAIN과 VALIDATION을 모두 통과한 부모를 실제로 사용한 경우에만 포함한다. 번호는 아래 목록의 1부터 시작한다.
3. 해당 레짐에 TRAIN과 VALIDATION을 모두 통과한 부모가 없으면 parentIndex를 생략하고, 해당 레짐의 실패 사례와 전체 평가 이력을 참고해 독립적인 신규 가설을 만든다.
4. UPTREND/HIGH 부모의 진입·청산 논리를 DOWNTREND 또는 SIDEWAYS 후보에 복사하거나 숫자만 바꿔 적용하지 않는다.
5. 같은 레짐의 부모를 개선할 때는 진입 논리, 청산 조건, 위험 설정 중 최소 하나를 실질적으로 개선한다.
6. 실패한 레짐은 기존 접근의 실패 원인을 분석하고 다른 시장 원리·진입 구조를 우선 탐색한다.
7. 후보마다 목표 레짐에 적합한 전략 유형과 진입 논리를 선택하고, 서로 다른 가설을 제시한다.
8. TRAIN 결과는 과거 데이터의 참고 정보일 뿐 미래 성과를 보장하지 않는다.
9. 독립 TEST 결과는 제공되지 않으며 추측하거나 후보 생성에 사용해서는 안 된다. VALIDATION 결과는 일반화 여부 판단과 실패 원인 분류에만 사용하고, 해당 구간에 맞춘 임계값 최적화는 하지 않는다.
10. 부모 전략의 규칙을 그대로 유지하는 단순 복제는 금지한다.

부모 전략 데이터:
${JSON.stringify(parents.map((parent, index) => ({
    parentIndex: index + 1,
    strategyName: parent.strategy_name,
    strategyType: parent.strategy_type,
    hypothesis: parent.hypothesis?.slice(0, 500) ?? null,
    parameters: {
      direction: parent.parameters.direction,
      risk: parent.parameters.risk,
      targetRegime: parent.parameters.targetRegime,
    },
    trainPassed: parent.train_passed,
    entry: parent.entry_rules,
    exit: parent.exit_rules,
    trainMetrics: compactMetrics(parent.train_metrics),
    validationMetrics: compactMetrics(parent.validation_metrics),
    validationPassed: parent.validation_passed,
    validationRejectionReason: parent.validation_rejection_reason?.slice(0, 500) ?? null,
  })))}

출력 형식:
{
  "candidates": [
    {
      "parentIndex": 1,
      "strategy": 전략 객체
    }
  ]
}
`;
}

export async function POST(request: NextRequest) {
  if (!isResearchAuthorized(request)) {
    return unauthorizedResearchResponse();
  }

  try {
    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        { success: false, error: '요청 JSON이 올바르지 않습니다.' },
        400,
      );
    }

    if (!isRecord(body)) {
      return jsonResponse(
        { success: false, error: '요청 데이터 형식이 올바르지 않습니다.' },
        400,
      );
    }

    const cycleIdValue = body.cycleId;
    const generationValue = body.generation ?? 1;

    if (
      !(
        (typeof cycleIdValue === 'string' && /^[1-9]\d*$/.test(cycleIdValue)) ||
        (typeof cycleIdValue === 'number' &&
          Number.isSafeInteger(cycleIdValue) &&
          cycleIdValue > 0)
      )
    ) {
      return jsonResponse(
        { success: false, error: '올바른 연구 사이클 ID가 필요합니다.' },
        400,
      );
    }

    if (
      typeof generationValue !== 'number' ||
      !Number.isInteger(generationValue) ||
      generationValue < 1 ||
      generationValue > MAX_GENERATION
    ) {
      return jsonResponse(
        { success: false, error: '세대는 1~6 사이의 정수여야 합니다.' },
        400,
      );
    }

    const cycleId = String(cycleIdValue);
    const generation = generationValue;
    const sql = getDatabase();

    const cycles = await sql`
      SELECT
        id,
        cycle_name,
        instrument,
        timeframe,
        status,
        research_config,
        total_candidates
      FROM ai_research_cycles
      WHERE id = ${cycleId}
      LIMIT 1
    `;

    if (cycles.length === 0) {
      return jsonResponse(
        { success: false, error: '해당 연구 사이클을 찾을 수 없습니다.' },
        404,
      );
    }

    const cycle = cycles[0] as ResearchCycle;

    if (!['CREATED', 'RUNNING'].includes(cycle.status)) {
      return jsonResponse(
        {
          success: false,
          error: `현재 상태(${cycle.status})에서는 후보를 생성할 수 없습니다.`,
        },
        409,
      );
    }

    if (
      cycle.instrument !== 'BTC-USDT' ||
      !['1H', '4H', '1D'].includes(cycle.timeframe)
    ) {
      return jsonResponse(
        {
          success: false,
          error: '지원하지 않는 연구 대상 또는 시간봉입니다.',
        },
        400,
      );
    }

    const existingGenerationRows = await sql`
      SELECT parameters->'targetRegime' AS target_regime
      FROM ai_strategy_candidates
      WHERE cycle_id = ${cycleId}
        AND generation = ${generation}
    `;

    const config =
      isRecord(cycle.research_config) ? cycle.research_config : {};
    const configuredCandidateCount = Number(config.candidateCount ?? 8);
    const continuousResearchContext = isRecord(config.continuousResearchContext)
      ? config.continuousResearchContext
      : null;
    const targetCandidatesPerGeneration =
      Number.isInteger(configuredCandidateCount) &&
      configuredCandidateCount >= REGIME_TARGET_SCHEDULE.length &&
      configuredCandidateCount <= MAX_CANDIDATES
        ? configuredCandidateCount
        : 8;

    const existingGenerationCount = existingGenerationRows.length;
    if (existingGenerationCount >= targetCandidatesPerGeneration) {
      return jsonResponse({
        success: true,
        message: `${generation}세대 목표 후보 수(${targetCandidatesPerGeneration}개)가 이미 충족되었습니다.`,
        cycleId,
        generation,
        requestedCount: 0,
        generatedCount: 0,
        savedCount: 0,
        status: 'RUNNING',
      });
    }

    // Respect the candidate count stored when the research cycle was created.
    // The standard cycle config is six candidates per generation: one per regime.
    const candidateCount = targetCandidatesPerGeneration - existingGenerationCount;
    // Ask for alternatives rather than exactly one model proposal per empty slot.
    // Initial batches get two alternatives per regime; partial/remainder batches
    // get three, so duplicate or malformed proposals do not strand the cycle.
    const proposalMultiplier = candidateCount === targetCandidatesPerGeneration ? 2 : 3;
    const requestedCandidateCount = Math.min(MAX_CANDIDATES, candidateCount * proposalMultiplier);

    let parents: ParentCandidate[] = [];

    if (generation > 1) {
      const previousGeneration = generation - 1;

      const previousPending = await sql`
        SELECT COUNT(*)::int AS count
        FROM ai_strategy_candidates
        WHERE cycle_id = ${cycleId}
          AND generation = ${previousGeneration}
          AND status = 'GENERATED'
      `;

      if (Number(previousPending[0]?.count ?? 0) > 0) {
        return jsonResponse(
          {
            success: false,
            error: `${previousGeneration}세대 후보 평가가 아직 완료되지 않았습니다.`,
          },
          409,
        );
      }

      const parentRows = await sql`
        SELECT
          c.id,
          c.strategy_name,
          c.strategy_type,
          c.hypothesis,
          c.parameters,
          c.entry_rules,
          c.exit_rules,
          e.metrics AS train_metrics,
          COALESCE(v.metrics, '{}'::jsonb) AS validation_metrics
        FROM ai_strategy_candidates c
        INNER JOIN ai_strategy_evaluations e
          ON e.candidate_id = c.id
          AND e.dataset_role = 'TRAIN'
          AND e.evaluation_stage = 'TRAINING'
          AND e.passed = TRUE
        LEFT JOIN LATERAL (
          SELECT metrics
          FROM ai_strategy_evaluations
          WHERE candidate_id = c.id
            AND dataset_role = 'VALIDATION'
            AND evaluation_stage = 'VALIDATION'
            AND passed = TRUE
          ORDER BY created_at DESC
          LIMIT 1
        ) v ON TRUE
        WHERE c.cycle_id = ${cycleId}
          AND c.generation = ${previousGeneration}
          AND EXISTS (
            SELECT 1
            FROM ai_strategy_evaluations v2
            WHERE v2.candidate_id = c.id
              AND v2.dataset_role = 'VALIDATION'
              AND v2.evaluation_stage = 'VALIDATION'
              AND v2.passed = TRUE
          )
        ORDER BY
          e.profit_factor DESC NULLS LAST,
          e.total_return_pct DESC NULLS LAST
        LIMIT ${MAX_CANDIDATES}
      `;

      parents = parentRows.map((row) => ({
        id: String(row.id),
        strategy_name: String(row.strategy_name),
        strategy_type: String(row.strategy_type),
        hypothesis: row.hypothesis ? String(row.hypothesis) : null,
        parameters: isRecord(row.parameters) ? row.parameters : {},
        entry_rules: isRecord(row.entry_rules) ? row.entry_rules : {},
        exit_rules: isRecord(row.exit_rules) ? row.exit_rules : {},
        train_metrics: isRecord(row.train_metrics) ? row.train_metrics : {},
        train_passed: true,
        validation_metrics: isRecord(row.validation_metrics) ? row.validation_metrics : {},
        validation_passed: true,
        validation_rejection_reason: null,
        rejection_reason: null,
      }));

      if (parents.length === 0) {
        const failedParentRows = await sql`
          SELECT
            c.id,
            c.strategy_name,
            c.strategy_type,
            c.hypothesis,
            c.parameters,
            c.entry_rules,
            c.exit_rules,
            COALESCE(e.metrics, '{}'::jsonb) AS train_metrics,
            COALESCE(e.passed, FALSE) AS train_passed,
            COALESCE(v.metrics, '{}'::jsonb) AS validation_metrics,
            COALESCE(v.passed, FALSE) AS validation_passed,
            v.rejection_reason AS validation_rejection_reason,
            COALESCE(e.rejection_reason, c.rejection_reason) AS rejection_reason
          FROM ai_strategy_candidates c
          LEFT JOIN LATERAL (
            SELECT
              metrics,
              passed,
              rejection_reason,
              profit_factor,
              total_return_pct
            FROM ai_strategy_evaluations
            WHERE candidate_id = c.id
              AND dataset_role = 'TRAIN'
              AND evaluation_stage = 'TRAINING'
            ORDER BY created_at DESC
            LIMIT 1
          ) e ON TRUE
          LEFT JOIN LATERAL (
            SELECT metrics, passed, rejection_reason
            FROM ai_strategy_evaluations
            WHERE candidate_id = c.id
              AND dataset_role = 'VALIDATION'
              AND evaluation_stage = 'VALIDATION'
            ORDER BY created_at DESC
            LIMIT 1
          ) v ON TRUE
          WHERE c.cycle_id = ${cycleId}
            AND c.generation = ${previousGeneration}
            AND c.status = 'REJECTED'
          ORDER BY
            (e.profit_factor IS NOT NULL) DESC,
            e.profit_factor DESC NULLS LAST,
            e.total_return_pct DESC NULLS LAST,
            c.id ASC
          LIMIT ${MAX_CANDIDATES}
        `;

        parents = failedParentRows.map((row) => ({
          id: String(row.id),
          strategy_name: String(row.strategy_name),
          strategy_type: String(row.strategy_type),
          hypothesis: row.hypothesis ? String(row.hypothesis) : null,
          parameters: isRecord(row.parameters) ? row.parameters : {},
          entry_rules: isRecord(row.entry_rules) ? row.entry_rules : {},
          exit_rules: isRecord(row.exit_rules) ? row.exit_rules : {},
          train_metrics: isRecord(row.train_metrics) ? row.train_metrics : {},
          train_passed: row.train_passed === true,
          validation_metrics: isRecord(row.validation_metrics) ? row.validation_metrics : {},
          validation_passed: row.validation_passed === true,
          validation_rejection_reason: row.validation_rejection_reason
            ? String(row.validation_rejection_reason)
            : null,
          rejection_reason: row.rejection_reason
            ? String(row.rejection_reason)
            : 'TRAIN 평가 통과 기준 미달',
        }));
      }

      if (parents.length === 0) {
        return jsonResponse(
          {
            success: false,
            error:
              '이전 세대에서 분석할 완료 후보를 찾지 못했습니다. 이전 세대 평가 상태를 확인해 주세요.',
          },
          422,
        );
      }
    }

    const existingRows = await sql`
      SELECT
        c.strategy_name,
        c.strategy_type,
        c.hypothesis,
        c.parameters,
        c.entry_rules,
        c.exit_rules
      FROM ai_strategy_candidates c
      WHERE c.cycle_id = ${cycleId}
         OR c.cycle_id IN (
           SELECT id
           FROM ai_research_cycles
           WHERE status = 'COMPLETED'
             AND id < ${cycleId}
           ORDER BY id DESC
           LIMIT 2
         )
      ORDER BY c.cycle_id DESC, c.generation DESC, c.id DESC
      LIMIT 120
    `;

    // Keep the full completed-cycle hypothesis archive for hard deduplication.
    // Prompt context remains limited to recent cycles below to avoid unbounded token growth.
    const historicalFingerprintRows = await sql`
      SELECT
        c.cycle_id,
        c.strategy_name,
        c.strategy_type,
        c.parameters,
        c.entry_rules
      FROM ai_strategy_candidates c
      INNER JOIN ai_research_cycles r ON r.id = c.cycle_id
      WHERE r.status = 'COMPLETED'
        AND c.cycle_id < ${cycleId}
      ORDER BY c.id DESC
      LIMIT 5000
    `;

    const seenFingerprints = new Set<string>();
    const fingerprintOwners = new Map<string, string>();
    const seenNames = new Set<string>();

    // Recent/current rows are processed first so duplicate messages identify the
    // most relevant prior example; the archive then prevents older hypotheses
    // from silently reappearing after they leave the recent prompt window.
    for (const row of [...existingRows, ...historicalFingerprintRows]) {
      const parameters = isRecord(row.parameters) ? row.parameters : {};
      const strategyName = String(row.strategy_name).trim();

      seenNames.add(strategyName.toLowerCase());

      const fingerprint = strategyFingerprint({
        direction: parameters.direction,
        targetRegime: parameters.targetRegime,
        entry: row.entry_rules,
      });
      seenFingerprints.add(fingerprint);
      if (!fingerprintOwners.has(fingerprint)) {
        fingerprintOwners.set(fingerprint, strategyName);
      }
    }

    // Give Gemini a bounded, regime-balanced sample of older mechanisms.
    // This is candidate-structure history only: no TEST/Lockbox outcomes are read.
    const recentFingerprints = new Set<string>();
    for (const row of existingRows) {
      const parameters = isRecord(row.parameters) ? row.parameters : {};
      recentFingerprints.add(strategyFingerprint({
        direction: parameters.direction,
        targetRegime: parameters.targetRegime,
        entry: row.entry_rules,
      }));
    }

    const archivedStrategyProfiles: Array<Record<string, unknown>> = [];
    const archivedFingerprints = new Set<string>();
    const archivedRegimeCounts = new Map<string, number>();

    for (const row of historicalFingerprintRows) {
      const parameters = isRecord(row.parameters) ? row.parameters : {};
      const targetRegime = isRecord(parameters.targetRegime)
        ? parameters.targetRegime
        : null;
      if (!targetRegime) continue;

      const fingerprint = strategyFingerprint({
        direction: parameters.direction,
        targetRegime,
        entry: row.entry_rules,
      });
      if (
        recentFingerprints.has(fingerprint) ||
        archivedFingerprints.has(fingerprint)
      ) {
        continue;
      }

      const regimeKey = `${String(targetRegime.trend ?? '')}|${String(targetRegime.volatility ?? '')}`;
      const regimeCount = archivedRegimeCounts.get(regimeKey) ?? 0;
      if (regimeCount >= 8) continue;

      archivedStrategyProfiles.push({
        cycleId: Number(row.cycle_id),
        strategyName: String(row.strategy_name ?? ''),
        strategyType: String(row.strategy_type ?? ''),
        direction: String(parameters.direction ?? ''),
        targetRegime,
        entry: normalizeEntryStructure(row.entry_rules),
      });
      archivedFingerprints.add(fingerprint);
      archivedRegimeCounts.set(regimeKey, regimeCount + 1);

      if (archivedStrategyProfiles.length >= 48) break;
    }

    // Across six generations, eight candidates per generation yield eight candidates per regime.
    // Preserve already-saved slots, but allow multiple candidates per regime.
    const regimeQuota = targetCandidatesPerGeneration / REGIME_TARGET_SCHEDULE.length;
    const existingRegimeCounts = new Map<string, number>();
    for (const row of existingGenerationRows) {
      const target = isRecord(row.target_regime) ? row.target_regime : {};
      const key = `${String(target.trend ?? '')}|${String(target.volatility ?? '')}`;
      existingRegimeCounts.set(key, (existingRegimeCounts.get(key) ?? 0) + 1);
    }
    const scheduledTargets = getGenerationRegimeTargets(generation, targetCandidatesPerGeneration);
    const scheduledSeen = new Map<string, number>();
    const availableRegimeTargets: Array<{ trend: string; volatility: string }> = [];
    for (const target of scheduledTargets) {
      const key = `${target.trend}|${target.volatility}`;
      const slot = scheduledSeen.get(key) ?? 0;
      scheduledSeen.set(key, slot + 1);
      if (slot >= (existingRegimeCounts.get(key) ?? 0) && slot < regimeQuota) {
        availableRegimeTargets.push(target);
      }
    }

    // Existing rows can be regime-skewed when earlier model batches were only
    // partially accepted. In that case, the number of under-filled regime slots
    // can exceed the remaining total candidate slots (e.g. 4 saved candidates,
    // including a duplicate regime, with only 2 total slots left). Never abort
    // the whole research cycle for this recoverable imbalance: preserve the
    // exact per-generation candidate cap and prioritize the first scheduled
    // under-represented regimes.
    const expectedRegimeTargets = availableRegimeTargets.slice(0, candidateCount);
    if (availableRegimeTargets.length > candidateCount) {
      console.warn('[ai-research-generate] Regime slot imbalance; limiting proposals to remaining candidate capacity.', {
        cycleId,
        generation,
        targetCandidatesPerGeneration,
        existingGenerationCount,
        candidateCount,
        availableRegimeSlotCount: availableRegimeTargets.length,
        existingRegimeCounts: Object.fromEntries(existingRegimeCounts),
        selectedRegimeTargets: expectedRegimeTargets,
      });
    }
    if (expectedRegimeTargets.length !== candidateCount) {
      throw new Error(
        `세대별 레짐 후보 슬롯을 복구할 수 없습니다. 목표 후보 ${targetCandidatesPerGeneration}개, 기존 후보 ${existingGenerationCount}개, 남은 후보 ${candidateCount}개, 사용 가능한 레짐 슬롯 ${availableRegimeTargets.length}개입니다. targetRegime 분포를 확인해 주세요.`,
      );
    }
    const proposalRegimeTargets = expectedRegimeTargets.flatMap((target) =>
      Array.from({ length: proposalMultiplier }, () => target),
    );
    if (proposalRegimeTargets.length !== requestedCandidateCount) {
      throw new Error('대체 후보 요청 수와 목표 레짐 슬롯 수가 일치하지 않습니다.');
    }
    // Preserve evidence from every prior candidate, not only TRAIN-passing parents.
    // This prevents a successful candidate in one regime from hiding failure data
    // for other regimes when Gemini proposes the next generation.
    const historyRows = generation > 1 ? await sql`
      SELECT
        c.generation,
        c.strategy_name,
        c.strategy_type,
        c.parameters->'targetRegime' AS target_regime,
        COALESCE(train.metrics, '{}'::jsonb) AS train_metrics,
        COALESCE(train.passed, FALSE) AS train_passed,
        train.rejection_reason AS train_rejection_reason,
        COALESCE(validation.metrics, '{}'::jsonb) AS validation_metrics,
        validation.passed AS validation_passed,
        validation.rejection_reason AS validation_rejection_reason
      FROM ai_strategy_candidates c
      LEFT JOIN LATERAL (
        SELECT metrics, passed, rejection_reason
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id
          AND dataset_role = 'TRAIN'
          AND evaluation_stage = 'TRAINING'
        ORDER BY created_at DESC
        LIMIT 1
      ) train ON TRUE
      LEFT JOIN LATERAL (
        SELECT metrics, passed, rejection_reason
        FROM ai_strategy_evaluations
        WHERE candidate_id = c.id
          AND dataset_role = 'VALIDATION'
          AND evaluation_stage = 'VALIDATION'
        ORDER BY created_at DESC
        LIMIT 1
      ) validation ON TRUE
      WHERE c.cycle_id = ${cycleId}
        AND c.generation < ${generation}
      ORDER BY c.generation ASC, c.id ASC
      LIMIT 60
    ` : [];

    const researchHistory = historyRows.map((row) => ({
      generation: Number(row.generation),
      strategyName: String(row.strategy_name),
      strategyType: String(row.strategy_type),
      targetRegime: isRecord(row.target_regime) ? row.target_regime : null,
      trainPassed: row.train_passed === true,
      trainMetrics: isRecord(row.train_metrics) ? compactMetrics(row.train_metrics) : {},
      trainRejectionReason: row.train_rejection_reason ? String(row.train_rejection_reason).slice(0, 300) : null,
      validationPassed: typeof row.validation_passed === 'boolean' ? row.validation_passed : null,
      validationMetrics: isRecord(row.validation_metrics) ? compactMetrics(row.validation_metrics) : {},
      validationRejectionReason: row.validation_rejection_reason ? String(row.validation_rejection_reason).slice(0, 300) : null,
    }));

    let reviewGuidance: string[] = [];
    if (generation > 1) {
      try {
        const reviewRows = await sql`
          SELECT review
          FROM ai_research_generation_reviews
          WHERE cycle_id = ${cycleId}
            AND generation = ${generation - 1}
          LIMIT 1
        `;
        const previousReview = reviewRows[0]?.review;
        if (isRecord(previousReview) && Array.isArray(previousReview.nextGeneration)) {
          reviewGuidance = previousReview.nextGeneration
            .filter((item): item is string => typeof item === 'string')
            .slice(0, 8);
        }
      } catch (error) {
        console.warn(
          '[ai-research-generate] Previous generation review unavailable:',
          error instanceof Error ? error.message : 'Unknown error',
        );
      }
    }

    // Gemini is the primary strategy researcher. Local deterministic templates are
    // intentionally not used here: the model must interpret the regime plan,
    // prior generation review, and candidate evidence to propose new hypotheses.
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('Gemini API 키가 등록되지 않아 AI 전략 후보를 생성할 수 없습니다.');
    }

    const regimeRows = await sql`
      SELECT
        trend_regime,
        volatility_regime,
        COUNT(*)::int AS candle_count,
        ROUND(AVG(confidence), 1) AS average_confidence
      FROM market_regimes
      WHERE instrument = ${cycle.instrument}
        AND timeframe = ${cycle.timeframe}
        AND candle_time <= ${Number(config.dataSnapshot && isRecord(config.dataSnapshot) ? config.dataSnapshot.latestCandleTime : 0)}
        AND reasons @> ${JSON.stringify([REGIME_CLASSIFIER_MARKER])}::jsonb
      GROUP BY trend_regime, volatility_regime
      ORDER BY trend_regime, volatility_regime
    `;

    const marketRegimeDistribution = regimeRows.map((row) => ({
      trend: String(row.trend_regime),
      volatility: String(row.volatility_regime),
      candles: Number(row.candle_count),
      averageConfidence: Number(row.average_confidence),
    }));

    if (marketRegimeDistribution.length !== 6) {
      throw new Error(
        '시장 레짐 분포가 6개 조합으로 완성되지 않아 Gemini 전략 생성을 중단했습니다.',
      );
    }

    // Carry the last failed model-output diagnosis into the next attempt.
    // Retrying the same model is intentional, but repeating an identical prompt
    // after a malformed or fully rejected batch can create an endless loop.
    const retryStateRows = await sql`
      SELECT attempt_count, last_error
      FROM ai_research_runs
      WHERE cycle_id = ${cycleId}
      LIMIT 1
    `;
    const previousGenerationError = typeof retryStateRows[0]?.last_error === 'string'
      ? String(retryStateRows[0].last_error).slice(0, 1600)
      : '';
    const retryCorrection = previousGenerationError
      ? `

[직전 생성 시도 오류에 대한 필수 수정]
직전 시도는 Gemini 응답 또는 후보 검증 단계에서 실패했다.
오류 진단: ${previousGenerationError}
이번 요청에서는 위 오류를 반복하지 말고 반드시 수정하라.
최상위 JSON 객체의 키는 정확히 "candidates"여야 하며, 값은 정확히 ${requestedCandidateCount}개 항목을 가진 배열이어야 한다.
각 배열 항목은 유효한 StrategySpec 객체이거나 {"strategy": StrategySpec} 형식이어야 한다.
기존 후보와 이름만 바꾼 중복 전략을 제안하지 말고, 요구된 targetRegime 슬롯과 필수 StrategySpec 필드를 모두 충족하라.
검증 기준을 낮추거나 필드를 생략하지 말고, 실패 원인을 반영해 새로운 가설을 설계하라.
`
      : '';

    const regimeFailureDiagnostics = buildRegimeFailureDiagnostics(existingRows, researchHistory);
    const generationPrompt = buildSystemInstruction(
      cycle.timeframe,
      requestedCandidateCount,
      generation,
      proposalRegimeTargets.map((target) => ({ trend: target.trend, volatility: target.volatility })),
      parents,
      existingRows,
      reviewGuidance,
      marketRegimeDistribution,
      researchHistory,
    ) + `

[장기 연구 아카이브 — 이전 완료 사이클의 진입 가설]
${JSON.stringify(archivedStrategyProfiles)}
위 목록은 최근 사이클 프롬프트에 포함되지 않은 과거 진입 메커니즘이다.
이 목록과 동일하거나 숫자 임계값만 바꾼 구조를 다시 제안하지 말고, 완전히 다른 시장 가설을 설계한다.
이 아카이브는 후보 구조만 포함하며 독립 TEST/Lockbox 성과는 포함하지 않는다.
` + `

[레짐별 실패 진단 — TRAIN/VALIDATION 전용]
${JSON.stringify(regimeFailureDiagnostics)}
위 진단은 TRAIN 및 VALIDATION 평가 기록만으로 작성되었다. 독립 TEST/Lockbox 기록은 조회하거나 추론하지 않았다.
필수 적용 규칙:
- 후보별로 동일 레짐의 실패 카테고리와 실패 진입 메커니즘을 먼저 확인하고, 같은 메커니즘의 임계값·손절·익절·보유시간만 바꾸어 재제출하지 않는다.
- 거래 수가 최소 기준 미만인 표본 부족과, 거래 수는 충분하지만 PF/수익률이 기준 미달인 수익성 실패를 명확히 구분한다.
- PF가 1 미만인 메커니즘은 음의 기대값 관측으로 분류하고, PF가 1 이상 1.2 미만이면 기준 미달의 약한 우위로 분류한다. 어느 경우에도 기준을 낮추지 않는다.
- 횡보 레짐의 반복 RSI 과매수/과매도 신호, 하락 레짐의 단순 EMA 하향 돌파+거래량 증가, 상승·일반변동의 단순 EMA 정배열/회복 신호가 실패 사례에 있으면 그 진입 원리를 반복하지 않는다.
- 새 후보의 hypothesis에는 이전 실패 원인과 무엇이 실질적으로 다른지, 그 가설이 틀렸다고 판단할 무효화 조건을 구체적으로 적는다.
- 성공 후보가 없는 레짐을 공백으로 유지하며, UPTREND/HIGH의 성공을 다른 레짐에 일반화하지 않는다.
` + (continuousResearchContext
      ? `\n\n[이전 연구 사이클의 학습 결과]\n${JSON.stringify(continuousResearchContext).slice(0, 12000)}\n이 내용은 다음 가설 설계를 위한 과거 관측 정보다. 성과를 보장하는 근거로 해석하지 말고, 실패 원인을 직접 반영하되 목표 레짐 다양성과 독립 검증 원칙을 유지한다.`
      : '') + retryCorrection;

    const geminiResponse = await requestGeminiWithFallback(
      apiKey,
      {
        contents: [{ role: 'user', parts: [{ text: generationPrompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          maxOutputTokens: 12288,
          temperature: previousGenerationError ? 0.35 : 0.2,
          thinkingConfig: { thinkingLevel: 'MINIMAL' },
        },
      },
      cycleId,
      150_000,
    );

    const extracted = extractGeminiFinalText(geminiResponse.responseText);
    if (!extracted.text) {
      throw new Error(
        'Gemini 전략 생성 응답에 최종 텍스트가 없습니다: ' +
        JSON.stringify(extracted.diagnostic).slice(0, 900),
      );
    }

    const finishReasons = extracted.diagnostic.candidates
      .map((candidate) => candidate.finishReason)
      .filter((reason): reason is string => Boolean(reason));
    const wasTruncated = finishReasons.includes('MAX_TOKENS');
    const generatedJson = extractJson(extracted.text);
    if (!generatedJson) {
      const reason = wasTruncated
        ? 'Gemini 출력이 MAX_TOKENS 제한으로 잘렸습니다.'
        : 'Gemini 응답에 완전한 JSON 객체가 없습니다.';
      throw new Error(
        `${reason} 자동 재시도 대상입니다. 모델 응답 진단: ${JSON.stringify(extracted.diagnostic).slice(0, 900)}`,
      );
    }

    const generatedPayload: unknown = JSON.parse(generatedJson);
    if (
      !isRecord(generatedPayload) ||
      !Array.isArray(generatedPayload.candidates)
    ) {
      throw new Error('Gemini 전략 생성 결과에 candidates 배열이 없습니다.');
    }

    const generatedCandidates = generatedPayload.candidates;
    if (generatedCandidates.length !== requestedCandidateCount) {
      throw new Error(
        `Gemini가 후보 ${generatedCandidates.length}개를 반환했습니다. 정확히 ${requestedCandidateCount}개가 필요합니다.`,
      );
    }

    console.info('[ai-research-generate] Gemini candidate batch received', {
      cycleId,
      generation,
      model: geminiResponse.model,
      requestedCandidateCount,
      targetSlotCount: candidateCount,
      proposalMultiplier,
      candidateCount: generatedCandidates.length,
    });

    const savedCandidates: Array<{
      id: string;
      name: string;
      strategyType: string;
      generation: number;
      parentCandidateId: string | null;
    }> = [];

    const rejectedCandidates: Array<{
      index: number;
      errors: string[];
    }> = [];
    let attemptedCount = 0;
    const savedRegimeSlots = new Set<string>();

    for (
      let index = 0;
      index < generatedCandidates.length && savedCandidates.length < candidateCount;
      index++
    ) {
      attemptedCount += 1;
      const expectedTargetRegime = proposalRegimeTargets[index];
      const rawItem = generatedCandidates[index];
      const expectedSlotKey = expectedTargetRegime ? `${expectedTargetRegime.trend}|${expectedTargetRegime.volatility}` : '';
      if (expectedSlotKey && savedRegimeSlots.has(expectedSlotKey)) continue;

      let rawStrategy: unknown = rawItem;
      let parentCandidateId: string | null = null;

      // Gemini may wrap the StrategySpec in { strategy } and include parent lineage.
      // Parent lineage remains optional when no TRAIN-passing parent exists.
      if (!isRecord(rawItem)) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['전략 후보 형식이 올바르지 않습니다.'],
        });
        continue;
      }

      const item = rawItem as GeneratedItem;
      if (item.strategy !== undefined) {
        rawStrategy = item.strategy;
      }

      if (item.parentIndex !== undefined) {
        const parentIndex = item.parentIndex;
        if (
          typeof parentIndex !== 'number' ||
          !Number.isInteger(parentIndex) ||
          parentIndex < 1 ||
          parentIndex > parents.length
        ) {
          rejectedCandidates.push({
            index: index + 1,
            errors: ['유효하지 않은 부모 전략 번호입니다.'],
          });
          continue;
        }
        parentCandidateId = parents[parentIndex - 1].id;
      }

      const validation = validateStrategySpec(rawStrategy);

      if (!validation.valid || !validation.strategy) {
        rejectedCandidates.push({
          index: index + 1,
          errors: validation.errors,
        });
        continue;
      }

      const strategy = validation.strategy;
      const parentTargetRegime = item.parentIndex !== undefined
        ? parents[Number(item.parentIndex) - 1]?.parameters.targetRegime
        : null;

      if (!strategy.targetRegime) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['목표 시장 레짐(targetRegime)이 명시되지 않았습니다.'],
        });
        continue;
      }

      if (
        item.parentIndex !== undefined &&
        (!parents[Number(item.parentIndex) - 1]?.train_passed ||
          !parents[Number(item.parentIndex) - 1]?.validation_passed ||
          !isRecord(parentTargetRegime) ||
          parentTargetRegime.trend !== strategy.targetRegime.trend ||
          parentTargetRegime.volatility !== strategy.targetRegime.volatility)
      ) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['부모 전략은 TRAIN·VALIDATION 통과 여부와 목표 레짐이 후보와 일치해야 합니다.'],
        });
        continue;
      }

      if (
        expectedTargetRegime &&
        (strategy.targetRegime.trend !== expectedTargetRegime.trend ||
          strategy.targetRegime.volatility !== expectedTargetRegime.volatility)
      ) {
        rejectedCandidates.push({
          index: index + 1,
          errors: [
            `후보 ${index + 1}의 목표 레짐이 연구 계획과 다릅니다. 기대값: ${expectedTargetRegime.trend}/${expectedTargetRegime.volatility}`,
          ],
        });
        continue;
      }

      if (
        strategy.instrument !== cycle.instrument ||
        strategy.timeframe !== cycle.timeframe
      ) {
        rejectedCandidates.push({
          index: index + 1,
          errors: ['연구 사이클의 대상 또는 시간봉과 일치하지 않습니다.'],
        });
        continue;
      }

      const normalizedName = strategy.name.trim().toLowerCase();

      if (seenNames.has(normalizedName)) {
        rejectedCandidates.push({
          index: index + 1,
          errors: [`전략 이름이 기존 후보와 중복됩니다: "${strategy.name}". 이름만 바꾸지 말고 진입 가설 자체를 바꿔야 합니다.`],
        });
        continue;
      }

      const fingerprint = strategyFingerprint(strategy);
      const duplicateOwner = fingerprintOwners.get(fingerprint);

      if (seenFingerprints.has(fingerprint)) {
        rejectedCandidates.push({
          index: index + 1,
          errors: [
            `목표 레짐·방향·진입 메커니즘이 기존 전략 "${duplicateOwner ?? '기존 후보'}"와 중복됩니다. 숫자 임계값, 손절·익절, 보유시간, 위험관리 또는 strategyType만 바꾸는 것은 새로운 연구 가설이 아닙니다. MACD 등 의미상 동등한 표현도 동일하게 취급됩니다.`,
          ],
        });
        continue;
      }

      seenNames.add(normalizedName);
      seenFingerprints.add(fingerprint);
      fingerprintOwners.set(fingerprint, strategy.name);

      const parameters = {
        specVersion: strategy.specVersion,
        generationSource: 'GEMINI',
        generationModel: geminiResponse.model,
        generationPromptVersion: GENERATION_PROMPT_VERSION,
        description: strategy.description,
        direction: strategy.direction,
        timeframe: strategy.timeframe,
        risk: strategy.risk,
        targetRegime: strategy.targetRegime,
      };

      const inserted = await sql`
        INSERT INTO ai_strategy_candidates (
          cycle_id,
          parent_candidate_id,
          strategy_name,
          strategy_version,
          generation,
          strategy_type,
          hypothesis,
          parameters,
          entry_rules,
          exit_rules,
          status,
          created_at,
          updated_at
        )
        VALUES (
          ${cycleId},
          ${parentCandidateId},
          ${strategy.name},
          ${String(STRATEGY_SPEC_VERSION)},
          ${generation},
          ${strategy.strategyType},
          ${strategy.hypothesis},
          ${JSON.stringify(parameters)}::jsonb,
          ${JSON.stringify(strategy.entry)}::jsonb,
          ${JSON.stringify(strategy.exit)}::jsonb,
          'GENERATED',
          NOW(),
          NOW()
        )
        RETURNING id, strategy_name, strategy_type
      `;

      const saved = inserted[0];

      savedRegimeSlots.add(`${strategy.targetRegime.trend}|${strategy.targetRegime.volatility}`);
      savedCandidates.push({
        id: String(saved.id),
        name: String(saved.strategy_name),
        strategyType: String(saved.strategy_type),
        generation,
        parentCandidateId,
      });
    }

    if (savedCandidates.length > 0) {
      await sql`
        UPDATE ai_research_cycles
        SET total_candidates = (
          SELECT COUNT(*)::int
          FROM ai_strategy_candidates
          WHERE cycle_id = ${cycleId}
        )
        WHERE id = ${cycleId}
      `;
    }

    if (savedCandidates.length === 0) {
      return jsonResponse(
        {
          success: false,
          error: '검증 및 중복 검사를 통과한 전략 후보가 없습니다.',
          cycleId,
          generation,
          requestedCount: requestedCandidateCount,
          targetSlotCount: candidateCount,
          generatedCount: generatedCandidates.length,
          attemptedCount,
          savedCount: 0,
          rejectedCandidates,
        },
        422,
      );
    }

    return jsonResponse({
      success: true,
      message: `${generation}세대 전략 후보 생성 및 저장이 완료되었습니다.`,
      cycleId,
      generation,
      requestedCount: requestedCandidateCount,
      targetSlotCount: candidateCount,
      generatedCount: generatedCandidates.length,
      attemptedCount,
      savedCount: savedCandidates.length,
      rejectedCount: rejectedCandidates.length,
      candidates: savedCandidates,
      rejectedCandidates,
      generationEngine: 'GEMINI',
      generationModel: geminiResponse.model,
      status: 'RUNNING',
    });
  } catch (error) {
    console.error('AI research generation error:', error);

    return jsonResponse(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'AI 전략 생성 중 서버 오류가 발생했습니다.',
      },
      500,
    );
  }
}
