/**
 * What the "Condition for this run" card offers for a block, and how a saved
 * change reads. Kept apart from the component so it can be tested without a
 * browser. See docs/CONDITION_OVERRIDES.md.
 */
import type { ConditionOverride, Run, StepConfig } from '../api.ts';

/** The four things a person can pick. `workflow` means no change. */
export type ConditionMode = 'workflow' | 'expression' | 'then' | 'else';

export interface ConditionChoice {
  mode: ConditionMode;
  label: string;
}

const END_OF_RUN = '$end';

/** Where a target of a condition block leads, in words. An empty target is the next block. */
function targetLabel(run: Run, step: StepConfig, key: 'then' | 'else'): string {
  const target = String(step.with[key] ?? '');
  if (target === END_OF_RUN) return 'finish the run';
  if (!target) {
    const index = run.definition.steps.findIndex((candidate) => candidate.id === step.id);
    const next = run.definition.steps[index + 1];
    return next ? `continue with "${next.name || next.id}"` : 'finish the run';
  }
  const block = run.definition.steps.find((candidate) => candidate.id === target);
  return `go to "${block?.name || target}"`;
}

/** The expression the workflow checks for this block: a condition block's expression, or another block's `if`. */
export function workflowCondition(step: StepConfig): string {
  return step.type === 'condition' ? String(step.with.expression ?? '') : (step.if ?? '');
}

export function conditionChoices(run: Run, step: StepConfig): ConditionChoice[] {
  const isBlock = step.type === 'condition';
  return [
    { mode: 'workflow', label: 'Check the workflow condition' },
    { mode: 'expression', label: 'Check another expression' },
    { mode: 'then', label: isBlock ? `Treat it as true: ${targetLabel(run, step, 'then')}` : 'Always run this block' },
    { mode: 'else', label: isBlock ? `Treat it as false: ${targetLabel(run, step, 'else')}` : 'Always skip this block' },
  ];
}

/** The mode a saved change stands for. */
export function modeOf(override: ConditionOverride | undefined): ConditionMode {
  if (!override) return 'workflow';
  return override.branch ?? 'expression';
}

/** The change to send for a picked mode, or null to go back to the workflow condition. */
export function overrideFor(mode: ConditionMode, expression: string, once: boolean): ConditionOverride | null {
  if (mode === 'workflow') return null;
  const base = mode === 'expression' ? { expression: expression.trim() } : { branch: mode };
  return once ? { ...base, once } : base;
}

/** One line for the card's summary and the step timeline. */
export function describeOverride(run: Run, step: StepConfig, override: ConditionOverride | undefined): string {
  if (!override) return 'from the workflow';
  const choice = conditionChoices(run, step).find((candidate) => candidate.mode === modeOf(override))!;
  const what = override.expression ? `checks ${override.expression}` : choice.label.charAt(0).toLowerCase() + choice.label.slice(1);
  return `changed for this run: ${what}${override.once ? ' (next time only)' : ''}`;
}

/** Whether the run page can change this block's condition. Mirrors `hasCondition` on the server. */
export function hasCondition(step: StepConfig): boolean {
  return step.type === 'condition' || Boolean(step.if?.trim());
}
