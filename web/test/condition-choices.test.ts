/** The "Condition for this run" card (web/src/run-view/condition-choices.ts): choices, saved changes and their summary. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, StepConfig } from '../src/api.ts';
import { conditionChoices, describeOverride, hasCondition, modeOf, overrideFor, workflowCondition } from '../src/run-view/condition-choices.ts';

const check: StepConfig = { id: 'check', type: 'condition', name: 'Tests passed?', with: { expression: 'steps.tests.output.passed', then: '', else: 'fix' } };
const fix: StepConfig = { id: 'fix', type: 'claude', name: 'Fix tests', with: {} };
const deploy: StepConfig = { id: 'deploy', type: 'shell', name: 'Deploy', if: "trigger.env == 'staging'", with: {} };
const plain: StepConfig = { id: 'plain', type: 'shell', with: {} };

const run = {
  id: 'r1',
  definition: { triggers: [], environment: {}, notifications: [], steps: [fix, check, deploy, plain] },
  context: { trigger: {}, steps: {} },
} as unknown as Run;

test('a condition block offers its targets as branches; other blocks offer run or skip', () => {
  assert.deepEqual(
    conditionChoices(run, check).map((choice) => choice.label),
    ['Check the workflow condition', 'Check another expression', 'Treat it as true: continue with "Deploy"', 'Treat it as false: go to "Fix tests"'],
  );
  assert.deepEqual(conditionChoices(run, deploy).slice(2).map((choice) => choice.label), ['Always run this block', 'Always skip this block']);
  assert.equal(conditionChoices(run, { ...check, with: { ...check.with, then: '$end' } })[2].label, 'Treat it as true: finish the run');
});

test('which blocks have a condition, and what the workflow checks', () => {
  assert.deepEqual([check, deploy, plain].map(hasCondition), [true, true, false]);
  assert.equal(workflowCondition(check), 'steps.tests.output.passed');
  assert.equal(workflowCondition(deploy), "trigger.env == 'staging'");
});

test('a picked mode becomes the change sent to the server, and back', () => {
  assert.equal(overrideFor('workflow', 'x', true), null);
  assert.deepEqual(overrideFor('expression', '  true ', false), { expression: 'true' });
  assert.deepEqual(overrideFor('then', '', true), { branch: 'then', once: true });
  assert.equal(modeOf(undefined), 'workflow');
  assert.equal(modeOf({ branch: 'else' }), 'else');
  assert.equal(modeOf({ expression: 'true' }), 'expression');
});

test('the summary says what changed', () => {
  assert.equal(describeOverride(run, check, undefined), 'from the workflow');
  assert.equal(describeOverride(run, check, { branch: 'else', once: true }), 'changed for this run: treat it as false: go to "Fix tests" (next time only)');
  assert.equal(describeOverride(run, deploy, { expression: 'true' }), 'changed for this run: checks true');
});
