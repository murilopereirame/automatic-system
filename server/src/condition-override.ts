/**
 * A person can change how a condition of a running workflow is decided, from
 * the run page (see docs/CONDITION_OVERRIDES.md). "A condition" is either a
 * condition block's `expression` or the `if` of any block. The change is kept
 * on the run, never on the workflow:
 *
 *  - `expression`: check another expression instead of the workflow's
 *  - `branch`: check nothing and take the "then" (true) or "else" (false) branch
 *
 * Both the engine (for `if`) and the condition block ask `decideCondition`,
 * so the two always behave the same way.
 */
import { checkExpression, evaluate, truthy } from './expression.js';
import { SCOPE_NAMES, type ConditionOverride, type RunContext, type StepConfig } from './types.js';

export interface ConditionDecision {
  result: boolean;
  /** The expression that was checked, or null when a person picked the branch. */
  expression: string | null;
  /** Who decided: the workflow's expression, a person's expression, or a person's branch. */
  source: 'workflow' | 'expression' | 'branch';
}

/**
 * Decides a condition of `step`. `workflowExpression` is what the workflow says
 * (the block's `expression`, or its `if`). An override used `once` is removed
 * from the context here; the caller saves the run.
 */
export function decideCondition(context: RunContext, step: StepConfig, workflowExpression: string, scope: Record<string, unknown>): ConditionDecision {
  const override = context.conditionOverrides?.[step.id];
  if (override?.once) delete context.conditionOverrides![step.id];
  if (override?.branch) return { result: override.branch === 'then', expression: null, source: 'branch' };
  if (override?.expression) return { result: truthy(evaluate(override.expression, scope)), expression: override.expression, source: 'expression' };
  return { result: truthy(evaluate(workflowExpression, scope)), expression: workflowExpression, source: 'workflow' };
}

/** Whether a block has a condition a person can change: a condition block, or a block with `if`. */
export function hasCondition(step: StepConfig): boolean {
  return step.type === 'condition' || Boolean(step.if?.trim());
}

/** Checks and normalises an override sent by the UI or the API. Throws with a message for the person. */
export function validateOverride(input: unknown): ConditionOverride {
  if (!input || typeof input !== 'object') throw new Error('Send an expression or a branch');
  const { expression, branch, once } = input as Record<string, unknown>;
  if (once !== undefined && typeof once !== 'boolean') throw new Error('once must be true or false');
  const hasExpression = typeof expression === 'string' && expression.trim() !== '';
  if (hasExpression === (branch !== undefined)) throw new Error('Send either an expression or a branch, not both');
  if (branch !== undefined) {
    if (branch !== 'then' && branch !== 'else') throw new Error('branch must be "then" or "else"');
    return { branch, ...(once ? { once } : {}) };
  }
  const source = (expression as string).trim();
  checkExpression(source, SCOPE_NAMES);
  return { expression: source, ...(once ? { once } : {}) };
}
