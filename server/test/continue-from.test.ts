/** Continuing a run from a block a person picks (docs/CONTINUE_FROM.md). */
import './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyEnvironment, type StepConfig, type Workflow } from '../src/types.js';

const engine = await import('../src/engine/engine.js');
const runs = await import('../src/store/runs.js');
const { createWorkflow } = await import('../src/store/workflows.js');

function workflowWith(steps: StepConfig[]): Workflow {
  return createWorkflow({ name: `test-${Math.random()}`, definition: { triggers: [], environment: emptyEnvironment(), notifications: [], steps } });
}

async function runToRest(workflow: Workflow) {
  const run = engine.startRun(workflow, {});
  await engine.waitForIdle();
  return runs.getRun(run.id)!;
}

const skipped = (runId: string) => runs.listEvents(runId).filter((event) => event.type === 'step_skipped').map((event) => event.stepId);
const started = (runId: string) => runs.listEvents(runId).filter((event) => event.type === 'step_started').map((event) => event.stepId);

test('continuing from a later block passes over the blocks in between', async () => {
  const workflow = workflowWith([
    { id: 'broken', type: 'shell', with: { command: 'exit 1' } },
    { id: 'middle', type: 'shell', with: { command: 'echo middle' } },
    { id: 'last', type: 'shell', with: { command: 'echo "middle was {{= steps.middle.skipped ? \'skipped\' : \'run\' }}"' } },
  ]);
  let run = await runToRest(workflow);
  assert.equal(run.status, 'failed');

  engine.continueFrom(run.id, 'last');
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(skipped(run.id), ['broken', 'middle']);
  assert.match((run.context.steps.last.output as any).output, /middle was skipped/);
  const event = runs.listEvents(run.id).find((candidate) => candidate.type === 'continued_from')!;
  assert.deepEqual(event.data, { stepId: 'last', fromStep: 'broken', passedOver: ['broken', 'middle'] });
});

test('continuing from an earlier block runs it and the blocks after it again, also after the run succeeded', async () => {
  const workflow = workflowWith([
    { id: 'first', type: 'shell', with: { command: 'echo one' } },
    { id: 'second', type: 'shell', with: { command: 'echo two' } },
    { id: 'third', type: 'shell', with: { command: 'echo three' } },
  ]);
  let run = await runToRest(workflow);
  assert.equal(run.status, 'succeeded');

  engine.continueFrom(run.id, 'second');
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(started(run.id), ['first', 'second', 'third', 'second', 'third']);
  assert.deepEqual(skipped(run.id), []);
  assert.equal(run.context.timing?.second?.attempts, 2);
});

test('continuing while a block runs stops it first', async () => {
  const workflow = workflowWith([
    { id: 'stuck', type: 'shell', with: { command: 'sleep 30' } },
    { id: 'other', type: 'shell', with: { command: 'echo other' } },
    { id: 'target', type: 'shell', with: { command: 'echo target' } },
  ]);
  const run = engine.startRun(workflow, {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  engine.continueFrom(run.id, 'target');
  await engine.waitForIdle();

  const done = runs.getRun(run.id)!;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(skipped(run.id), ['stuck', 'other']);
  assert.ok(done.context.timing?.stuck?.endedAt, 'the stopped block has an end time');
});

test('continuing from a waiting run dismisses its approval, and a paused block runs without pausing again', async () => {
  const workflow = workflowWith([
    { id: 'gate', type: 'approval', with: { message: 'ok?' } },
    { id: 'checked', type: 'shell', pauseBefore: true, with: { command: 'echo checked' } },
  ]);
  let run = await runToRest(workflow);
  assert.equal(run.status, 'waiting');

  engine.continueFrom(run.id, 'checked');
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(runs.listApprovals({ runId: run.id, status: 'pending' }), []);
  assert.deepEqual(skipped(run.id), ['gate']);
});

test('continuing from a block resets the going-back counters', async () => {
  const workflow = workflowWith([
    { id: 'work', type: 'shell', with: { command: 'echo work' } },
    { id: 'check', type: 'condition', with: { expression: 'false', else: 'work', maxRepeats: '1' } },
  ]);
  let run = await runToRest(workflow);
  assert.equal(run.status, 'failed', 'the condition gave up after one repeat');

  engine.continueFrom(run.id, 'work');
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'failed');
  assert.match(run.error ?? '', /already went back 1 times/);
  assert.equal(started(run.id).filter((id) => id === 'work').length, 4, 'one repeat again after the reset');
});

test('refuses unknown blocks and cleaned-up runs', async () => {
  const run = await runToRest(workflowWith([{ id: 'only', type: 'shell', with: { command: 'echo hi' } }]));
  assert.throws(() => engine.continueFrom(run.id, 'missing'), /no block "missing"/);
  await engine.cleanUpRun(run.id, 'manual');
  assert.throws(() => engine.continueFrom(run.id, 'only'), /cleaned up/);
});
