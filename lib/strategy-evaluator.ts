
import {
  StrategyCondition,
  StrategyConditionGroup,
  StrategyField,
  StrategyOperand,
  StrategySpec,
} from './strategy-spec';

export type StrategyMarketData = Partial<
  Record<StrategyField, number | null>
>;

export type StrategySignal = 'LONG' | 'SHORT' | null;

export interface StrategyEvaluationResult {
  signal: StrategySignal;
  longConditionMet: boolean;
  shortConditionMet: boolean;
  reasons: string[];
}

function getOperandValue(
  operand: StrategyOperand,
  marketData: StrategyMarketData,
): number | null {
  if (operand.type === 'NUMBER') {
    return Number.isFinite(operand.value)
      ? operand.value
      : null;
  }

  const value = marketData[operand.value];

  if (
    typeof value !== 'number' ||
    !Number.isFinite(value)
  ) {
    return null;
  }

  return value;
}

function evaluateCondition(
  condition: StrategyCondition,
  current: StrategyMarketData,
  previous: StrategyMarketData,
): boolean {
  const left = getOperandValue(condition.left, current);
  const right = getOperandValue(condition.right, current);

  if (left === null || right === null) {
    return false;
  }

  switch (condition.operator) {
    case 'GT':
      return left > right;

    case 'GTE':
      return left >= right;

    case 'LT':
      return left < right;

    case 'LTE':
      return left <= right;

    case 'EQ':
      return left === right;

    case 'CROSS_ABOVE': {
      const previousLeft = getOperandValue(
        condition.left,
        previous,
      );

      const previousRight = getOperandValue(
        condition.right,
        previous,
      );

      if (
        previousLeft === null ||
        previousRight === null
      ) {
        return false;
      }

      return (
        previousLeft <= previousRight &&
        left > right
      );
    }

    case 'CROSS_BELOW': {
      const previousLeft = getOperandValue(
        condition.left,
        previous,
      );

      const previousRight = getOperandValue(
        condition.right,
        previous,
      );

      if (
        previousLeft === null ||
        previousRight === null
      ) {
        return false;
      }

      return (
        previousLeft >= previousRight &&
        left < right
      );
    }

    default:
      return false;
  }
}

function evaluateConditionGroup(
  group: StrategyConditionGroup | undefined,
  current: StrategyMarketData,
  previous: StrategyMarketData,
): boolean {
  if (
    group === undefined ||
    group.conditions.length === 0
  ) {
    return false;
  }

  if (group.logic === 'ALL') {
    return group.conditions.every((condition) =>
      evaluateCondition(condition, current, previous),
    );
  }

  return group.conditions.some((condition) =>
    evaluateCondition(condition, current, previous),
  );
}

export function evaluateStrategySignal(
  strategy: StrategySpec,
  current: StrategyMarketData,
  previous: StrategyMarketData,
): StrategyEvaluationResult {
  const longConditionMet =
    strategy.direction !== 'SHORT_ONLY' &&
    evaluateConditionGroup(
      strategy.entry.long,
      current,
      previous,
    );

  const shortConditionMet =
    strategy.direction !== 'LONG_ONLY' &&
    evaluateConditionGroup(
      strategy.entry.short,
      current,
      previous,
    );

  const reasons: string[] = [];

  if (longConditionMet) {
    reasons.push('LONG_ENTRY_CONDITIONS_MET');
  }

  if (shortConditionMet) {
    reasons.push('SHORT_ENTRY_CONDITIONS_MET');
  }

  // 양방향 조건이 동시에 충족되면 임의로 방향을 선택하지 않는다.
  if (longConditionMet && shortConditionMet) {
    return {
      signal: null,
      longConditionMet,
      shortConditionMet,
      reasons: ['CONFLICTING_SIGNALS'],
    };
  }

  if (longConditionMet) {
    return {
      signal: 'LONG',
      longConditionMet,
      shortConditionMet,
      reasons,
    };
  }

  if (shortConditionMet) {
    return {
      signal: 'SHORT',
      longConditionMet,
      shortConditionMet,
      reasons,
    };
  }

  return {
    signal: null,
    longConditionMet,
    shortConditionMet,
    reasons: ['NO_ENTRY_SIGNAL'],
  };
}
