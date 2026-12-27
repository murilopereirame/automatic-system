/** The "ClickUp task updated" trigger, and the example that labels pull requests with it. */
import { mockApi, tempDir } from './helpers.js';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { emptyEnvironment } from '../src/types.js';

interface FakeTask { id: string; status: string; tags: string[]; date_updated: string; closed?: boolean; unassigned?: boolean }
let tasks: FakeTask[] = [];
let comments: Record<string, { id: string; comment_text: string; date: string; user: { id: number; username: string } }[]> = {};
const raw = (task: FakeTask) => ({
  id: task.id, name: `Task ${task.id}`, status: { status: task.status }, tags: task.tags.map((name) => ({ name })),
  date_updated: task.date_updated, assignees: task.unassigned ? [] : [{ id: 7, username: 'me' }],
});
const clickup = await mockApi(({ url }) => {
  if (url === '/user') return { user: { id: 7 } };
  if (url === '/team') return { teams: [{ id: 'team1' }] };
  if (url.startsWith('/team/team1/task')) {
    // One task per page, to exercise paging.
    const page = Number(new URLSearchParams(url.split('?')[1]).get('page'));
    const open = tasks.filter((task) => !task.closed && !task.unassigned);
    return { tasks: open.slice(page, page + 1).map(raw), last_page: page >= open.length - 1 };
  }
  const comment = url.match(/^\/task\/(\w+)\/comment$/);
  if (comment) return { comments: comments[comment[1]] ?? [] };
  const task = tasks.find((candidate) => url.startsWith(`/task/${candidate.id}?`));
  return task && raw(task);
});
process.env.CLICKUP_API_URL = clickup.url;
after(() => clickup.close());

const { createWorkflow } = await import('../src/store/workflows.js');
const { setSecret } = await import('../src/store/secrets.js');
const { pollUpdates } = await import('../src/triggers/clickup-updated.js');
const { parseFormula } = await import('../src/formula.js');
const engine = await import('../src/engine/engine.js');
const runs = await import('../src/store/runs.js');
setSecret('CLICKUP_TOKEN', 'pk_test');

beforeEach(() => {
  tasks = [{ id: 'a1', status: 'in progress', tags: ['old'], date_updated: '1' }, { id: 'b2', status: 'waiting production', tags: [], date_updated: '1' }];
  comments = {};
});

/** A poller for a new workflow: each call polls once and returns the changes it reported. */
function poller(settings: Record<string, unknown>) {
  const workflow = createWorkflow({ name: `updates ${Math.random()}`, enabled: false, definition: { environment: emptyEnvironment(), notifications: [], steps: [], triggers: [{ id: 'updates', type: 'clickup_updated', with: settings }] } });
  return async () => {
    const fired: any[] = [];
    await pollUpdates(workflow, workflow.definition.triggers[0], (payload) => void fired.push(payload));
    return fired.map(({ task, event }) => [task.id, event.type, event.status ?? event.tag ?? event.comment.text]);
  };
}

test('a status change starts a run, each time the task enters a wanted status', async () => {
  const poll = poller({ statuses: 'Waiting Production, done' });
  assert.deepEqual(await poll(), [], 'the first poll only records');
  tasks[0].status = 'waiting production';
  assert.deepEqual(await poll(), [['a1', 'status', 'waiting production']]);
  assert.deepEqual(await poll(), []);
  tasks[0].status = 'in progress';
  assert.deepEqual(await poll(), [], 'not a wanted status');
  tasks[0].status = 'waiting production';
  assert.deepEqual(await poll(), [['a1', 'status', 'waiting production']], 'it came back');
});

test('includeExisting, newly assigned, closed and unassigned tasks', async () => {
  const poll = poller({ statuses: 'waiting production, closed', includeExisting: true });
  assert.deepEqual(await poll(), [['b2', 'status', 'waiting production']]);
  tasks.push({ id: 'c3', status: 'waiting production', tags: ['x'], date_updated: '1' });
  assert.deepEqual(await poll(), [['c3', 'status', 'waiting production']]);
  Object.assign(tasks[0], { status: 'closed', closed: true });
  Object.assign(tasks[1], { status: 'closed', unassigned: true });
  assert.deepEqual(await poll(), [['a1', 'status', 'closed']], 'only the task that is still mine');
  tasks.pop();
  assert.deepEqual(await poll(), [], 'a deleted task is not an error');
  assert.deepEqual(await poll(), []);
});

test('added tags and new comments start runs, my own comments do not', async () => {
  comments.a1 = [{ id: '1', comment_text: 'before', date: '1000', user: { id: 8, username: 'ana' } }];
  const poll = poller({ onStatus: false, tags: 'urgent' });
  await poll();
  assert.deepEqual(await poll(), [], 'old comments are not news');
  tasks[0].tags = ['urgent', 'other'];
  tasks[0].status = 'review';
  assert.deepEqual(await poll(), [['a1', 'tag', 'urgent']]);
  const later = Date.now() + 1000;
  comments.a1.unshift({ id: '3', comment_text: 'mine', date: String(later + 1), user: { id: 7, username: 'me' } }, { id: '2', comment_text: 'please fix', date: String(later), user: { id: 8, username: 'ana' } });
  assert.deepEqual(await poll(), [['a1', 'comment', 'please fix']], 'found although date_updated did not change');
  assert.deepEqual(await poll(), []);
});

test('the label example labels the open pull requests of the task, and only those', async () => {
  const bin = path.join(tempDir, 'bin');
  const calls = path.join(tempDir, 'gh-calls');
  mkdirSync(bin, { recursive: true });
  const pull = (number: number, ref: string, title: string, labels: string[] = []) => ({ number, title, head: { ref }, html_url: `https://pr/${number}`, labels: labels.map((name) => ({ name })) });
  writeFileSync(path.join(tempDir, 'pulls.json'), JSON.stringify([
    pull(1, 'a1-add-thing', 'feat: thing'), pull(2, 'fix/a1', 'fix: thing', ['staging']), pull(3, 'other', '[A1] by title'),
    pull(4, 'a12-longer-id', 'feat: other task'), pull(5, 'a1-more', 'feat: more', ['waiting production']),
  ]));
  // Stands in for gh: lists the pulls through the real jq for the backend, nothing for the frontend, and records labelling.
  writeFileSync(path.join(bin, 'gh'), `#!/bin/bash
if [ "$2" = --paginate ]; then case "$3" in *backend*) jq -r "$5" '${tempDir}/pulls.json';; esac
else echo "$*" >> '${calls}'; fi
`);
  chmodSync(path.join(bin, 'gh'), 0o755);

  const input = parseFormula(readFileSync(path.join(import.meta.dirname, '../../examples/label-waiting-production.formula.yaml'), 'utf8'));
  const label = input.definition.steps[0];
  label.with.command = `export PATH='${bin}':"$PATH"\n${label.with.command}`;
  const workflow = createWorkflow({ ...input, enabled: false, definition: { ...input.definition, notifications: [] } });

  const run = engine.startRun(workflow, { task: { id: 'a1', name: 'Thing' } });
  const none = engine.startRun(workflow, { task: { id: 'zz9' } });
  await engine.waitForIdle();
  assert.equal(runs.getRun(run.id)!.error, undefined);
  assert.equal((runs.getRun(run.id)!.context.steps.label.output as any).output, 'Labelled: https://pr/1\nLabelled: https://pr/2\nLabelled: https://pr/3\nAlready labelled: https://pr/5\n');
  assert.equal((runs.getRun(none.id)!.context.steps.label.output as any).output, 'No open pull request found\n');
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [1, 2, 3].map((n) => `api --method POST repos/your-org/backend/issues/${n}/labels -f labels[]=waiting production --silent`));
});
