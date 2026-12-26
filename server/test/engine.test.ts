import './helpers.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { emptyEnvironment, type NotificationWebhook, type StepConfig, type Workflow } from '../src/types.js';

const engine = await import('../src/engine/engine.js');
const runs = await import('../src/store/runs.js');
const { createWorkflow } = await import('../src/store/workflows.js');
const { setSecret } = await import('../src/store/secrets.js');

function workflowWith(steps: StepConfig[], environment = emptyEnvironment(), notifications: NotificationWebhook[] = []): Workflow {
  return createWorkflow({ name: `test-${Math.random()}`, definition: { triggers: [], environment, notifications, steps } });
}

async function runToRest(workflow: Workflow, trigger = {}) {
  const run = engine.startRun(workflow, trigger);
  await engine.waitForIdle();
  return runs.getRun(run.id)!;
}

const eventTypes = (runId: string) => runs.listEvents(runId).map((event) => event.type);

test('runs steps in order and passes outputs between them', async () => {
  const workflow = workflowWith([
    { id: 'hello', type: 'shell', with: { command: 'echo "task={{trigger.task.name}}"' } },
    { id: 'again', type: 'shell', with: { command: 'echo "exit was {{steps.hello.output.exitCode}}"' } },
  ]);
  const run = await runToRest(workflow, { task: { name: 'Fix login' } });

  assert.equal(run.status, 'succeeded');
  assert.match((run.context.steps.hello.output as any).output, /task=Fix login/);
  assert.match((run.context.steps.again.output as any).output, /exit was 0/);
  assert.deepEqual(eventTypes(run.id).filter((type) => type.startsWith('step_')), ['step_started', 'step_finished', 'step_started', 'step_finished']);
});

test('a failing step fails the run, and retry continues from that step', async () => {
  const marker = path.join(process.env.AUTOWORKER_DATA_DIR!, 'retry-marker');
  const workflow = workflowWith([
    { id: 'once', type: 'shell', with: { command: 'echo ran >> count.txt' } },
    { id: 'flaky', type: 'shell', with: { command: `test -e ${marker}` } },
  ]);
  const failed = await runToRest(workflow);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.stepIndex, 1);
  assert.match(failed.error!, /exit code 1/);

  await import('node:fs').then((fs) => fs.writeFileSync(marker, ''));
  engine.retryRun(failed.id);
  await engine.waitForIdle();
  const retried = runs.getRun(failed.id)!;
  assert.equal(retried.status, 'succeeded');
  assert.equal(readFileSync(path.join(retried.workspace, 'count.txt'), 'utf8'), 'ran\n', 'the first step must not run again');
});

test('Claude output is recorded and the session continues across steps', async () => {
  const workflow = workflowWith([
    { id: 'implement', type: 'claude', with: { prompt: 'Implement {{trigger.task.name}}' } },
    { id: 'polish', type: 'claude', with: { prompt: 'Polish it' } },
  ]);
  const run = await runToRest(workflow, { task: { name: 'dark mode' } });

  assert.equal(run.status, 'succeeded');
  assert.equal(run.context.claudeSessionId, 'session-1');
  assert.equal((run.context.steps.implement.output as any).result, 'Done');
  assert.equal((run.context.steps.polish.output as any).result, 'Done (resumed)');
  const types = eventTypes(run.id);
  for (const expected of ['agent_prompt', 'agent_text', 'agent_tool', 'agent_tool_result']) assert.ok(types.includes(expected), expected);
});

test('each block records when it started and ended, and counts its attempts', async () => {
  const marker = path.join(process.env.AUTOWORKER_DATA_DIR!, 'timing-marker');
  const workflow = workflowWith([
    { id: 'first', type: 'shell', with: { command: 'true' } },
    { id: 'skipped', type: 'shell', if: 'false', with: { command: 'true' } },
    { id: 'flaky', type: 'shell', with: { command: `test -e ${marker}` } },
  ]);
  const failed = await runToRest(workflow);
  const timing = failed.context.timing!;
  assert.equal(timing.first.attempts, 1);
  assert.ok(timing.first.endedAt! >= timing.first.startedAt);
  assert.equal(timing.skipped, undefined, 'a block that never started has no timing');
  assert.ok(timing.flaky.endedAt, 'a failed block has ended');

  await import('node:fs').then((fs) => fs.writeFileSync(marker, ''));
  engine.retryRun(failed.id);
  await engine.waitForIdle();
  const retried = runs.getRun(failed.id)!.context.timing!;
  assert.equal(retried.flaky.attempts, 2);
  assert.ok(retried.flaky.startedAt >= timing.flaky.endedAt!);
  assert.equal(retried.first.attempts, 1);
});

test('a Claude error fails the run with its message', async () => {
  const run = await runToRest(workflowWith([{ id: 'c', type: 'claude', with: { prompt: 'FAIL please' } }]));
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'Claude could not do it');
});

test('approval pauses the run; reject sends feedback back to Claude; approve continues', async () => {
  const workflow = workflowWith([
    { id: 'implement', type: 'claude', with: { prompt: 'Build the feature' } },
    { id: 'review', type: 'approval', with: { message: 'Deploy to staging and check', onReject: 'implement' } },
    { id: 'after', type: 'shell', with: { command: 'echo "decision={{steps.review.output.decision}}"' } },
  ]);
  let run = await runToRest(workflow);
  assert.equal(run.status, 'waiting');
  let [approval] = runs.listApprovals({ runId: run.id, status: 'pending' });
  assert.equal(approval.message, 'Deploy to staging and check');

  engine.resolveApproval(approval.id, 'rejected', 'The button is misaligned');
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'waiting', 'after the rework the run waits for approval again');
  assert.match(readFileSync(path.join(run.workspace, 'claude-output.txt'), 'utf8'), /The button is misaligned/);

  [approval] = runs.listApprovals({ runId: run.id, status: 'pending' });
  engine.resolveApproval(approval.id, 'approved', '');
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'succeeded');
  assert.match((run.context.steps.after.output as any).output, /decision=approved/);
  assert.throws(() => engine.resolveApproval(approval.id, 'approved', ''), /no longer pending/);
});

test('rejecting without a go-back step cancels the run', async () => {
  const run = await runToRest(workflowWith([{ id: 'gate', type: 'approval', with: { message: 'ok?' } }]));
  const [approval] = runs.listApprovals({ runId: run.id, status: 'pending' });
  engine.resolveApproval(approval.id, 'rejected', 'no');
  assert.equal(runs.getRun(run.id)!.status, 'cancelled');
});

const skipped = (run: { id: string }) => runs.listEvents(run.id).filter((event) => event.type === 'step_skipped').map((event) => event.stepId);

test('a block whose "if" is false is skipped, and later blocks see that it has no output', async () => {
  const workflow = workflowWith([
    { id: 'urgent', type: 'shell', if: "trigger.task.priority == 'urgent'", with: { command: 'echo urgent' } },
    { id: 'always', type: 'shell', if: 'previous.skipped && isEmpty(steps.urgent.output)', with: { command: 'echo "was {{= previous.skipped ? \'skipped\' : \'run\' }}"' } },
  ]);
  const calm = await runToRest(workflow, { task: { priority: 'low' } });
  assert.equal(calm.status, 'succeeded');
  assert.deepEqual(calm.context.steps.urgent, { output: null, skipped: true });
  assert.match((calm.context.steps.always.output as any).output, /was skipped/);
  assert.deepEqual(skipped(calm), ['urgent']);

  const urgent = await runToRest(workflow, { task: { priority: 'urgent' } });
  assert.match((urgent.context.steps.urgent.output as any).output, /urgent/);
  assert.deepEqual(skipped(urgent), ['always']);
});

test('a condition block branches on the output of an earlier block', async () => {
  const workflow = workflowWith([
    { id: 'tests', type: 'shell', with: { command: 'exit {{trigger.code}}', continueOnError: true } },
    { id: 'passed', type: 'condition', with: { expression: 'steps.tests.output.exitCode == 0', else: 'report' } },
    { id: 'celebrate', type: 'shell', with: { command: 'echo yay' } },
    { id: 'stop', type: 'condition', with: { expression: 'true', then: '$end' } },
    { id: 'report', type: 'shell', with: { command: 'echo "failed with {{steps.tests.output.exitCode}}"' } },
  ]);

  const green = await runToRest(workflow, { code: 0 });
  assert.equal(green.status, 'succeeded');
  assert.deepEqual(green.context.steps.passed.output, { result: true, branch: 'then', goTo: null });
  assert.deepEqual(skipped(green), ['report'], 'the else branch is passed over when the run ends early');
  assert.equal(green.stepIndex, 5);

  const red = await runToRest(workflow, { code: 3 });
  assert.equal(red.status, 'succeeded');
  assert.deepEqual(red.context.steps.passed.output, { result: false, branch: 'else', goTo: 'report' });
  assert.deepEqual(skipped(red), ['celebrate', 'stop']);
  assert.match((red.context.steps.report.output as any).output, /failed with 3/);
  const [event] = runs.listEvents(red.id).filter((candidate) => candidate.type === 'condition');
  assert.deepEqual(event.data, { expression: 'steps.tests.output.exitCode == 0', result: false, goTo: 'report', source: 'workflow' });
});

test('a condition can send the run back, but only a limited number of times', async () => {
  const attempts = (limit: number): StepConfig[] => [
    { id: 'try', type: 'shell', with: { command: `echo x >> tries.txt; test $(wc -l < tries.txt) -ge ${limit}`, continueOnError: true } },
    { id: 'again', type: 'condition', with: { expression: 'previous.output.passed', else: 'try', maxRepeats: 2 } },
  ];
  const third = await runToRest(workflowWith(attempts(3)));
  assert.equal(third.status, 'succeeded', 'two repeats are enough to get to the third try');
  assert.equal(readFileSync(path.join(third.workspace, 'tries.txt'), 'utf8'), 'x\nx\nx\n');

  const never = await runToRest(workflowWith(attempts(9)));
  assert.equal(never.status, 'failed');
  assert.match(never.error!, /already went back 2 times/);
  assert.equal(readFileSync(path.join(never.workspace, 'tries.txt'), 'utf8'), 'x\nx\nx\n');
});

test('retrying a run that used up its repeats gives the condition a fresh set of repeats', async () => {
  const lines = (run: { workspace: string }) => readFileSync(path.join(run.workspace, 'tries.txt'), 'utf8').trim().split('\n').length;
  const workflow = workflowWith([
    { id: 'try', type: 'shell', with: { command: 'echo x >> tries.txt; test $(wc -l < tries.txt) -ge 5', continueOnError: true } },
    { id: 'again', type: 'condition', with: { expression: 'previous.output.passed', else: 'try', maxRepeats: 2 } },
  ]);
  const failed = await runToRest(workflow);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error!, /already went back 2 times/);
  assert.equal(lines(failed), 3);

  engine.retryRun(failed.id);
  await engine.waitForIdle();
  const retried = runs.getRun(failed.id)!;
  assert.equal(retried.status, 'succeeded', 'the retry goes back to "try" again instead of failing right away');
  assert.equal(lines(retried), 5);
  assert.deepEqual(retried.context.repeats, { again: 2 }, 'only the repeats since the retry are counted');
});

test('a condition that cannot be evaluated fails the run at that block', async () => {
  const run = await runToRest(workflowWith([{ id: 'broken', type: 'shell', if: "'abc' * 2", with: { command: 'echo no' } }]));
  assert.equal(run.status, 'failed');
  assert.match(run.error!, /needs numbers/);
});

test('cancelling stops a running command', async () => {
  const workflow = workflowWith([{ id: 'slow', type: 'shell', with: { command: 'sleep 30' } }]);
  const run = engine.startRun(workflow, {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  engine.cancelRun(run.id);
  await engine.waitForIdle();
  assert.equal(runs.getRun(run.id)!.status, 'cancelled');
});

test('skipping stops a stuck command and continues with the next block', async () => {
  const workflow = workflowWith([
    { id: 'stuck', type: 'shell', with: { command: 'sleep 30' } },
    { id: 'after', type: 'shell', with: { command: 'echo "stuck was {{= steps.stuck.skipped ? \'skipped\' : \'run\' }}"' } },
  ]);
  const run = engine.startRun(workflow, {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  engine.skipStep(run.id);
  await engine.waitForIdle();

  const done = runs.getRun(run.id)!;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(done.context.steps.stuck, { output: null, skipped: true });
  assert.match((done.context.steps.after.output as any).output, /stuck was skipped/);
  assert.deepEqual(skipped(done), ['stuck']);
});

test('skipping a failed block continues after it, and skipping an approval dismisses it', async () => {
  const workflow = workflowWith([
    { id: 'broken', type: 'shell', with: { command: 'exit 1' } },
    { id: 'gate', type: 'approval', with: { message: 'ok?' } },
    { id: 'after', type: 'shell', with: { command: 'echo done' } },
  ]);
  let run = await runToRest(workflow);
  assert.equal(run.status, 'failed');

  engine.skipStep(run.id);
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'waiting', 'the run went on to the approval');

  engine.skipStep(run.id);
  await engine.waitForIdle();
  run = runs.getRun(run.id)!;
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(skipped(run), ['broken', 'gate']);
  assert.deepEqual(runs.listApprovals({ runId: run.id, status: 'pending' }), []);
  assert.throws(() => engine.skipStep(run.id), /Only a run that is running, waiting, failed or cancelled/);
});

test('commands see formula variables and exposed secrets, but not the server environment', async () => {
  setSecret('EXPOSED', 'visible');
  setSecret('PRIVATE', 'hidden');
  const environment = { ...emptyEnvironment(), env: { GREETING: 'hi' }, secrets: ['EXPOSED'] };
  const workflow = workflowWith([{ id: 'env', type: 'shell', with: { command: 'env' } }], environment);
  const run = await runToRest(workflow);

  const output = (run.context.steps.env.output as any).output as string;
  assert.match(output, /GREETING=hi/);
  assert.match(output, /EXPOSED=visible/);
  assert.doesNotMatch(output, /hidden/);
  assert.doesNotMatch(output, /AUTOWORKER_TOKEN/);
});

test('memory files are written for Claude and read back for export', async () => {
  const { readMemory } = await import('../src/sandbox/environment.js');
  const { claudeConfigDir } = await import('../src/sandbox/agent.js');
  const environment = { ...emptyEnvironment(), memory: [{ path: 'CLAUDE.md', content: 'Use pnpm.' }] };
  const workflow = workflowWith([{ id: 'learn', type: 'shell', with: { command: 'echo "Tests need Redis." >> "$CLAUDE_CONFIG_DIR/CLAUDE.md"' } }], environment);
  await runToRest(workflow);

  assert.equal(claudeConfigDir(workflow.id).startsWith(process.env.AUTOWORKER_DATA_DIR!), true);
  assert.deepEqual(await readMemory(workflow), [{ path: 'CLAUDE.md', content: 'Use pnpm.Tests need Redis.\n' }]);
});

test('skills are written as SKILL.md files and exported with what was added on disk', async () => {
  const { readSkills } = await import('../src/sandbox/environment.js');
  const environment = { ...emptyEnvironment(), skills: [{ name: 'frontend-prompt', content: '---\nname: frontend-prompt\n---\nWrite the handoff.' }] };
  const addSkill = 'mkdir -p "$CLAUDE_CONFIG_DIR/skills/learned" && echo "New skill" > "$CLAUDE_CONFIG_DIR/skills/learned/SKILL.md" && cat "$CLAUDE_CONFIG_DIR/skills/frontend-prompt/SKILL.md"';
  const workflow = workflowWith([{ id: 'use', type: 'shell', with: { command: addSkill } }], environment);
  const run = await runToRest(workflow);

  assert.match((run.context.steps.use.output as any).output, /Write the handoff\./);
  assert.deepEqual(await readSkills(workflow), [
    { name: 'frontend-prompt', content: '---\nname: frontend-prompt\n---\nWrite the handoff.' },
    { name: 'learned', content: 'New skill\n' },
  ]);
});
