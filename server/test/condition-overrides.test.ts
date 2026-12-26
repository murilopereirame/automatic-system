import { TOKEN } from './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyEnvironment, type StepConfig, type Workflow } from '../src/types.js';

const engine = await import('../src/engine/engine.js');
const runs = await import('../src/store/runs.js');
const { createWorkflow } = await import('../src/store/workflows.js');
const { buildServer } = await import('../src/http/server.js');

function workflowWith(steps: StepConfig[]): Workflow {
  return createWorkflow({ name: `conditions-${Math.random()}`, definition: { triggers: [], environment: emptyEnvironment(), notifications: [], steps } });
}

async function startAndWait(workflow: Workflow, trigger = {}) {
  const run = engine.startRun(workflow, trigger);
  await engine.waitForIdle();
  return runs.getRun(run.id)!;
}

const pendingOf = (runId: string) => runs.listApprovals({ runId, status: 'pending' });
const ran = (runId: string) => Object.entries(runs.getRun(runId)!.context.steps).filter(([, result]) => !result.skipped).map(([id]) => id);

async function approve(runId: string) {
  const [approval] = pendingOf(runId);
  engine.resolveApproval(approval.id, 'approved', '');
  await engine.waitForIdle();
  return runs.getRun(runId)!;
}

/** Waits for a person first, so a test can change the condition before the run reaches it. */
const branching: StepConfig[] = [
  { id: 'gate', type: 'approval', with: { message: 'Go on?' } },
  { id: 'check', type: 'condition', with: { expression: 'trigger.ready == true', then: 'deploy', else: '$end' } },
  { id: 'deploy', type: 'shell', with: { command: 'echo deploy' } },
];

test('picking the "then" branch sends the run down it although the expression is false', async () => {
  const run = await startAndWait(workflowWith(branching), { ready: false });
  engine.setConditionOverride(run.id, 'check', { branch: 'then' });
  const finished = await approve(run.id);

  assert.equal(finished.status, 'succeeded');
  assert.deepEqual(finished.context.steps.check.output, { result: true, branch: 'then', goTo: 'deploy', overridden: 'branch' });
  assert.ok(ran(run.id).includes('deploy'));
  const logged = runs.listEvents(run.id).find((event) => event.type === 'condition')!;
  assert.equal(logged.data.source, 'branch');
  assert.equal(logged.data.expression, null);
});

test('a replaced expression is checked instead of the workflow one', async () => {
  const run = await startAndWait(workflowWith(branching), { ready: true });
  engine.setConditionOverride(run.id, 'check', { expression: 'trigger.ready == false' });
  const finished = await approve(run.id);

  assert.equal(finished.context.steps.check.output && (finished.context.steps.check.output as any).result, false);
  assert.equal(finished.context.steps.deploy.skipped, true, 'the else branch ended the run');
});

test('clearing the change goes back to the workflow expression', async () => {
  const run = await startAndWait(workflowWith(branching), { ready: true });
  engine.setConditionOverride(run.id, 'check', { branch: 'else' });
  engine.setConditionOverride(run.id, 'check', null);
  const finished = await approve(run.id);
  assert.equal((finished.context.steps.check.output as any).result, true);
  assert.equal((finished.context.steps.check.output as any).overridden, undefined);
});

test('a change used once applies to the next check only', async () => {
  // The condition goes back to "work" while it is false; forcing "else" once makes it loop one time.
  const workflow = workflowWith([
    { id: 'work', type: 'shell', with: { command: 'echo work' } },
    { id: 'gate', type: 'approval', with: { message: 'Check?' } },
    { id: 'check', type: 'condition', with: { expression: 'true', else: 'work', maxRepeats: '3' } },
  ]);
  const run = await startAndWait(workflow);
  engine.setConditionOverride(run.id, 'check', { branch: 'else', once: true });
  let current = await approve(run.id);
  assert.equal(current.status, 'waiting', 'the run went back to "work" and waits at the gate again');
  assert.equal(current.context.conditionOverrides?.check, undefined, 'the change was used up');
  assert.equal(current.context.repeats?.check, 1);

  current = await approve(run.id);
  assert.equal(current.status, 'succeeded', 'the second check used the workflow expression');
});

test('a block with "Run only if" can be forced to run or to be skipped', async () => {
  const workflow = workflowWith([
    { id: 'gate', type: 'approval', with: { message: 'Go on?' } },
    { id: 'never', type: 'shell', if: 'false', with: { command: 'echo never' } },
    { id: 'always', type: 'shell', if: 'true', with: { command: 'echo always' } },
  ]);
  const run = await startAndWait(workflow);
  engine.setConditionOverride(run.id, 'never', { branch: 'then' });
  engine.setConditionOverride(run.id, 'always', { branch: 'else' });
  const finished = await approve(run.id);

  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.context.steps.never.skipped, undefined, 'the block ran');
  assert.equal(finished.context.steps.always.skipped, true);
  const skipped = runs.listEvents(run.id).find((event) => event.type === 'step_skipped' && event.stepId === 'always')!;
  assert.match(String(skipped.data.reason), /a person chose to skip it/);
});

test('a run that failed at a condition can continue down a chosen branch on retry', async () => {
  const workflow = workflowWith([
    { id: 'work', type: 'shell', with: { command: 'echo work' } },
    { id: 'check', type: 'condition', with: { expression: 'false', else: 'work', maxRepeats: '1' } },
    { id: 'done', type: 'shell', with: { command: 'echo done' } },
  ]);
  const run = await startAndWait(workflow);
  assert.equal(run.status, 'failed', 'the condition ran out of repeats');

  engine.setConditionOverride(run.id, 'check', { branch: 'then' });
  engine.retryRun(run.id);
  await engine.waitForIdle();
  const finished = runs.getRun(run.id)!;
  assert.equal(finished.status, 'succeeded');
  assert.ok(ran(run.id).includes('done'));
});

test('changes that cannot apply are refused', async () => {
  const run = await startAndWait(
    workflowWith([
      { id: 'gate', type: 'approval', with: { message: 'Go on?' } },
      { id: 'check', type: 'condition', with: { expression: 'true' } },
      { id: 'plain', type: 'shell', with: { command: 'echo' } },
    ]),
  );
  assert.throws(() => engine.setConditionOverride(run.id, 'plain', { branch: 'then' }), /Only condition blocks/);
  assert.throws(() => engine.setConditionOverride(run.id, 'missing', { branch: 'then' }), /no block "missing"/);
  assert.throws(() => engine.setConditionOverride(run.id, 'check', { branch: 'maybe' }), /"then" or "else"/);
  assert.throws(() => engine.setConditionOverride(run.id, 'check', { branch: 'then', expression: 'true' }), /not both/);
  assert.throws(() => engine.setConditionOverride(run.id, 'check', {}), /either an expression or a branch/);
  assert.throws(() => engine.setConditionOverride(run.id, 'check', { expression: 'nope.value' }), /Unknown name "nope"/);
  assert.throws(() => engine.setConditionOverride(run.id, 'check', { expression: 'steps.(' }));

  await approve(run.id);
  assert.throws(() => engine.setConditionOverride(run.id, 'check', { branch: 'then' }), /finished/);
});

test('API: set and clear a condition change', async () => {
  const app = await buildServer();
  const headers = { authorization: `Bearer ${TOKEN}` };
  const run = await startAndWait(workflowWith(branching), { ready: false });

  const set = await app.inject({ method: 'PUT', url: `/api/runs/${run.id}/conditions/check`, headers, payload: { branch: 'then', once: true } });
  assert.equal(set.statusCode, 200);
  assert.deepEqual(set.json().context.conditionOverrides.check, { branch: 'then', once: true });
  const wrong = await app.inject({ method: 'PUT', url: `/api/runs/${run.id}/conditions/gate`, headers, payload: { branch: 'then' } });
  assert.equal(wrong.statusCode, 409);
  const cleared = await app.inject({ method: 'DELETE', url: `/api/runs/${run.id}/conditions/check`, headers });
  assert.equal(cleared.json().context.conditionOverrides.check, undefined);
  const events = runs.listEvents(run.id).map((event) => event.type);
  assert.ok(events.includes('condition_override_set') && events.includes('condition_override_cleared'));
  await app.close();
});
