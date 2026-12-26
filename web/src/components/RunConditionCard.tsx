/**
 * Changes how a condition of a running workflow is decided, for this run only:
 * check another expression, or skip the check and take one branch. For a
 * condition block the branches are its "When true" and "When false" targets;
 * for any other block with "Run only if" they are run it or skip it.
 * See docs/CONDITION_OVERRIDES.md.
 */
import { useEffect, useState } from 'react';
import { api, type Run, type StepConfig } from '../api.ts';
import { ErrorNote } from './common.tsx';
import { conditionChoices, describeOverride, modeOf, overrideFor, workflowCondition, type ConditionMode } from '../run-view/condition-choices.ts';

interface Props {
  run: Run;
  step: StepConfig;
  onSaved: () => void;
}

/** When the change takes effect, given where the run is. */
function timingNote(run: Run, step: StepConfig): string {
  const index = run.definition.steps.findIndex((candidate) => candidate.id === step.id);
  if (index === run.stepIndex && run.status === 'running') return 'This block is running now, so its condition was already checked. Your change applies the next time the run reaches it.';
  if (index < run.stepIndex) return 'The run is past this block. Your change applies if the run comes back to it, for example through a condition or a rejected approval.';
  if (index === run.stepIndex && run.status === 'failed') return 'Retry the run to check the condition again with your change.';
  return 'Your change applies when the run reaches this block.';
}

export function RunConditionCard({ run, step, onSaved }: Props) {
  const override = run.context.conditionOverrides?.[step.id];
  const savedMode = modeOf(override);
  const savedExpression = override?.expression ?? workflowCondition(step);
  const [mode, setMode] = useState<ConditionMode>(savedMode);
  const [expression, setExpression] = useState(savedExpression);
  const [once, setOnce] = useState(override?.once === true);
  const [error, setError] = useState<string>();
  // Follow the run when another tab, or the run itself (a change used once), changes it.
  useEffect(() => {
    setMode(savedMode);
    setExpression(savedExpression);
    setOnce(override?.once === true);
  }, [step.id, savedMode, savedExpression, override?.once]);

  const changed = mode !== savedMode || (mode === 'expression' && expression.trim() !== (override?.expression ?? '')) || (mode !== 'workflow' && once !== (override?.once === true));
  const invalid = mode === 'expression' && !expression.trim();
  const save = () => {
    const next = overrideFor(mode, expression, once);
    const action = next ? api.setRunCondition(run.id, step.id, next) : api.clearRunCondition(run.id, step.id);
    action.then(() => (setError(undefined), onSaved()), (reason: Error) => setError(reason.message));
  };

  return (
    <details className="card run-condition" open={override !== undefined || undefined}>
      <summary>
        <strong>Condition for this run</strong>
        <span className="muted">{describeOverride(run, step, override)}</span>
      </summary>
      <p className="muted">
        The workflow checks <code>{workflowCondition(step) || '(nothing)'}</code>.
      </p>
      <fieldset className="choice-list" aria-label="How this run decides">
        {conditionChoices(run, step).map((choice) => (
          <label key={choice.mode} className="choice">
            <input type="radio" name={`condition-${step.id}`} checked={mode === choice.mode} onChange={() => setMode(choice.mode)} />
            <span>{choice.label}</span>
          </label>
        ))}
      </fieldset>
      {mode === 'expression' && <input className="mono" aria-label="Expression for this run" value={expression} spellCheck={false} onChange={(event) => setExpression(event.target.value)} />}
      {mode !== 'workflow' && (
        <label className="field checkbox inline">
          <input type="checkbox" role="switch" checked={once} onChange={(event) => setOnce(event.target.checked)} />
          <span>Only the next time the run reaches this block</span>
        </label>
      )}
      <p className="muted">{timingNote(run, step)} Only this run changes; the workflow stays as it is.</p>
      <ErrorNote message={error} />
      <div className="actions">
        <button className="primary" disabled={!changed || invalid} onClick={save}>
          Save
        </button>
        {changed && (
          <button className="ghost" onClick={() => (setMode(savedMode), setExpression(savedExpression), setOnce(override?.once === true))}>
            Discard changes
          </button>
        )}
      </div>
    </details>
  );
}
