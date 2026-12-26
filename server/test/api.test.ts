import { TOKEN, waitFor } from './helpers.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';

const { buildServer } = await import('../src/http/server.js');
const { waitForIdle } = await import('../src/engine/engine.js');

let app: FastifyInstance;
const auth = { authorization: `Bearer ${TOKEN}` };

// The single `trigger` is the shape from before workflows could have several; the API still accepts it.
const definition = {
  trigger: { type: 'webhook', with: {} },
  environment: { env: { STAGE: 'test' }, secrets: ['API_KEY'] },
  steps: [{ id: 'echo', type: 'shell', with: { command: 'echo "ref={{trigger.ref}}"' } }],
};

before(async () => {
  app = await buildServer();
  await app.listen({ port: 0, host: '127.0.0.1' });
});
after(() => app.close());

test('the API requires authentication', async () => {
  assert.equal((await app.inject({ url: '/api/workflows' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/workflows', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/workflows', headers: auth })).statusCode, 200);
});

test('login sets a session cookie that grants access', async () => {
  const denied = await app.inject({ method: 'POST', url: '/api/login', payload: { token: 'nope' } });
  assert.equal(denied.statusCode, 401);

  const granted = await app.inject({ method: 'POST', url: '/api/login', payload: { token: TOKEN } });
  const cookie = String(granted.headers['set-cookie']).split(';')[0];
  assert.match(String(granted.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  assert.equal((await app.inject({ url: '/api/workflows', headers: { cookie } })).statusCode, 200);
});

test('secret values can be written but never read back', async () => {
  await app.inject({ method: 'PUT', url: '/api/secrets/API_KEY', headers: auth, payload: { value: 'super-secret' } });
  const listed = await app.inject({ url: '/api/secrets', headers: auth });
  assert.deepEqual(listed.json(), ['API_KEY']);
  assert.ok(!listed.body.includes('super-secret'));
  assert.equal((await app.inject({ method: 'PUT', url: '/api/secrets/bad-name', headers: auth, payload: { value: 'x' } })).statusCode, 400);
});

test('a workflow can be created, exported as a formula and imported again', async () => {
  const created = await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Roundtrip', definition } });
  assert.equal(created.statusCode, 200);
  const workflow = created.json();

  const formula = await app.inject({ url: `/api/workflows/${workflow.id}/formula`, headers: auth });
  assert.match(formula.body, /apiVersion: autoworker\/v1/);
  assert.match(formula.body, /STAGE: test/);
  assert.ok(!formula.body.includes('super-secret') && !formula.body.includes(workflow.hookSecret));

  const renamed = formula.body.replace('name: Roundtrip', 'name: Imported copy');
  const imported = await app.inject({ method: 'POST', url: '/api/formulas/import', headers: { ...auth, 'content-type': 'application/yaml' }, payload: renamed });
  assert.equal(imported.statusCode, 200);
  assert.deepEqual(imported.json().definition, workflow.definition);

  // Importing the same formula again updates the workflow instead of duplicating it.
  await app.inject({ method: 'POST', url: '/api/formulas/import', headers: { ...auth, 'content-type': 'application/yaml' }, payload: renamed });
  const names = (await app.inject({ url: '/api/workflows', headers: auth })).json().map((item: any) => item.name);
  assert.deepEqual(names.sort(), ['Imported copy', 'Roundtrip']);
});

test('invalid workflows are rejected with a helpful message', async () => {
  const bad = { ...definition, steps: [{ id: 'x', type: 'does_not_exist', with: {} }] };
  const response = await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Bad', definition: bad } });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error, /unknown type "does_not_exist"/);
});

test('a webhook starts a run only with the right secret', async () => {
  const workflow = (await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Hooked', definition } })).json();

  const denied = await app.inject({ method: 'POST', url: `/hooks/${workflow.id}?secret=wrong`, payload: { ref: 'main' } });
  assert.equal(denied.statusCode, 401);

  const accepted = await app.inject({ method: 'POST', url: `/hooks/${workflow.id}?secret=${workflow.hookSecret}`, payload: { ref: 'main' } });
  assert.equal(accepted.statusCode, 200);
  await waitForIdle();

  const [run] = (await app.inject({ url: `/api/runs?workflowId=${workflow.id}`, headers: auth })).json();
  assert.equal(run.status, 'succeeded');
  const detail = (await app.inject({ url: `/api/runs/${run.id}/events`, headers: auth })).json();
  assert.ok(detail.events.some((event: any) => event.type === 'output' && /ref=main/.test(event.data.text)));
});

test('a workflow with several triggers starts runs from each and reports which one fired', async () => {
  const several = {
    triggers: [
      { id: 'deploys', type: 'webhook' },
      { id: 'releases', type: 'webhook' },
    ],
    steps: [{ id: 'echo', type: 'shell', with: { command: 'echo "by={{triggeredBy.id}}"' } }],
  };
  const workflow = (await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Several', definition: several } })).json();
  const hook = (path: string) => app.inject({ method: 'POST', url: `/hooks/${workflow.id}${path}?secret=${workflow.hookSecret}`, payload: {} });

  assert.equal((await hook('/nope')).statusCode, 404);
  assert.equal((await hook('/releases')).statusCode, 200);
  assert.equal((await hook('')).statusCode, 200, 'the URL without a trigger id calls the first trigger');
  assert.equal((await app.inject({ method: 'POST', url: `/api/workflows/${workflow.id}/run`, headers: auth, payload: {} })).statusCode, 200);
  await waitForIdle();

  const runs = (await app.inject({ url: `/api/runs?workflowId=${workflow.id}`, headers: auth })).json();
  assert.deepEqual(runs.map((run: any) => run.context.triggeredBy.id).sort(), ['deploys', 'manual', 'releases']);

  const released = runs.find((run: any) => run.context.triggeredBy.id === 'releases');
  const detail = (await app.inject({ url: `/api/runs/${released.id}/events`, headers: auth })).json();
  const triggered = detail.events.find((event: any) => event.type === 'triggered');
  assert.deepEqual([triggered.data.trigger, triggered.data.triggerId], ['webhook', 'releases']);
  assert.ok(detail.events.some((event: any) => event.type === 'output' && /by=releases/.test(event.data.text)));
});

test('a run log comes in pages, newest first, and can be narrowed to one block', async () => {
  const chatty = {
    triggers: [],
    steps: [
      { id: 'first', type: 'shell', with: { command: 'echo one' } },
      { id: 'second', type: 'shell', with: { command: 'echo two' } },
    ],
  };
  const workflow = (await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Chatty', definition: chatty } })).json();
  const run = (await app.inject({ method: 'POST', url: `/api/workflows/${workflow.id}/run`, headers: auth, payload: {} })).json();
  await waitForIdle();
  const page = async (query: string) => (await app.inject({ url: `/api/runs/${run.id}/events?${query}`, headers: auth })).json();

  const all = await page('limit=1000');
  assert.equal(all.hasOlder, false);
  assert.equal((await app.inject({ url: `/api/runs/${run.id}`, headers: auth })).json().events, undefined, 'the run itself no longer carries its log');

  const newest = await page('limit=3');
  assert.deepEqual(newest.events.map((event: any) => event.id), all.events.slice(-3).map((event: any) => event.id), 'the newest page, oldest first');
  assert.equal(newest.hasOlder, true);
  const older = await page(`limit=3&before=${newest.events[0].id}`);
  assert.deepEqual(older.events.map((event: any) => event.id), all.events.slice(-6, -3).map((event: any) => event.id));

  const second = await page('stepId=second');
  assert.ok(second.events.length > 0);
  assert.ok(second.events.every((event: any) => event.stepId === 'second'));
  assert.ok(second.events.some((event: any) => event.type === 'output' && /two/.test(event.data.text)));
});

test('approvals show up as pending and can be resolved through the API', async () => {
  const gated = { ...definition, triggers: [], steps: [{ id: 'gate', type: 'approval', with: { message: 'Ship it?' } }] };
  const workflow = (await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Gated', definition: gated } })).json();
  const run = (await app.inject({ method: 'POST', url: `/api/workflows/${workflow.id}/run`, headers: auth, payload: {} })).json();
  await waitForIdle();

  const pending = (await app.inject({ url: '/api/approvals?status=pending', headers: auth })).json();
  const approval = pending.find((item: any) => item.runId === run.id);
  assert.equal(approval.message, 'Ship it?');
  assert.equal(approval.workflowName, 'Gated');

  const resolved = await app.inject({ method: 'POST', url: `/api/approvals/${approval.id}/resolve`, headers: auth, payload: { decision: 'approved' } });
  assert.equal(resolved.statusCode, 200);
  await waitForIdle();
  assert.equal((await app.inject({ url: `/api/runs/${run.id}`, headers: auth })).json().run.status, 'succeeded');
});

test('the web shell runs commands as the agent and refuses anonymous connections', async () => {
  const address = app.server.address() as { port: number };
  const url = `ws://127.0.0.1:${address.port}/api/shell`;

  const anonymous = new WebSocket(url);
  const closeCode = await new Promise((resolve) => anonymous.on('close', resolve));
  assert.equal(closeCode, 4401);

  const shell = new WebSocket(url, { headers: auth });
  let output = '';
  shell.on('message', (data) => (output += data.toString()));
  await new Promise((resolve) => shell.on('open', resolve));
  shell.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
  shell.send(JSON.stringify({ type: 'input', data: 'echo shell-$((40+2)); echo home=$HOME\r' }));
  await waitFor(() => /shell-42/.test(output) && /home=.*agent-home/.test(output));
  assert.doesNotMatch(output, new RegExp(TOKEN));
  shell.close();
});

test('values can be added to and removed from an open run through the API', async () => {
  const gated = { ...definition, triggers: [], steps: [{ id: 'gate', type: 'approval', with: { message: 'Add the URL' } }] };
  const workflow = (await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Values', definition: gated } })).json();
  const run = (await app.inject({ method: 'POST', url: `/api/workflows/${workflow.id}/run`, headers: auth, payload: {} })).json();
  await waitForIdle();

  const put = (name: string, payload: unknown) => app.inject({ method: 'PUT', url: `/api/runs/${run.id}/vars/${name}`, headers: auth, payload: payload as object });
  const set = await put('staging.url', { value: 'https://staging.example.com' });
  assert.equal(set.statusCode, 200);
  assert.deepEqual(set.json(), { vars: { staging: { url: 'https://staging.example.com' } } });
  assert.equal((await put('bad-name', { value: 1 })).statusCode, 400);
  assert.equal((await put('nothing', {})).statusCode, 400);

  const removed = await app.inject({ method: 'DELETE', url: `/api/runs/${run.id}/vars/staging.url`, headers: auth });
  assert.deepEqual(removed.json(), { vars: {} });
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/runs/${run.id}/vars/staging.url`, headers: auth })).statusCode, 409);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/runs/nope/vars/x', headers: auth, payload: { value: 1 } })).statusCode, 404);
});

test('a finished run can be cleaned up through the API, one at a time or all at once', async () => {
  const created = await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Cleanup API', definition: { steps: [{ id: 'touch', type: 'shell', with: { command: 'touch x' } }] } } });
  const workflow = created.json();
  assert.deepEqual(workflow.definition.cleanup, { when: 'never' });
  const start = async () => (await app.inject({ method: 'POST', url: `/api/workflows/${workflow.id}/run`, headers: auth, payload: {} })).json();
  const first = await start();
  const second = await start();
  await waitForIdle();

  const cleaned = await app.inject({ method: 'POST', url: `/api/runs/${first.id}/cleanup`, headers: auth, payload: {} });
  assert.equal(cleaned.statusCode, 200);
  assert.ok(cleaned.json().cleanedAt);
  const retry = await app.inject({ method: 'POST', url: `/api/runs/${first.id}/retry`, headers: auth, payload: {} });
  assert.equal(retry.statusCode, 409);

  const bulk = await app.inject({ method: 'POST', url: '/api/runs/cleanup', headers: auth, payload: { workflowId: workflow.id } });
  assert.deepEqual(bulk.json(), { cleaned: 1 });
  const detail = await app.inject({ url: `/api/runs/${second.id}`, headers: auth });
  assert.ok(detail.json().run.cleanedAt);
});

test('a run can continue from a block through the API', async () => {
  const gated = { ...definition, triggers: [], steps: [{ id: 'gate', type: 'approval', with: { message: 'ok?' } }, { id: 'after', type: 'shell', with: { command: 'echo after' } }] };
  const workflow = (await app.inject({ method: 'POST', url: '/api/workflows', headers: auth, payload: { name: 'Continue', definition: gated } })).json();
  const run = (await app.inject({ method: 'POST', url: `/api/workflows/${workflow.id}/run`, headers: auth, payload: {} })).json();
  await waitForIdle();

  const post = (payload: object) => app.inject({ method: 'POST', url: `/api/runs/${run.id}/continue-from`, headers: auth, payload });
  assert.equal((await post({})).statusCode, 400);
  assert.equal((await post({ stepId: 'nope' })).statusCode, 409);
  assert.equal((await post({ stepId: 'after' })).statusCode, 200);
  await waitForIdle();
  assert.equal((await app.inject({ url: `/api/runs/${run.id}`, headers: auth })).json().run.status, 'succeeded');
  assert.equal((await app.inject({ method: 'POST', url: '/api/runs/missing/continue-from', headers: auth, payload: { stepId: 'after' } })).statusCode, 404);
});
