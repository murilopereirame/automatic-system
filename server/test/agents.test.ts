/** Provider agnostic agent blocks: the built-in agents' command lines and parsers, custom agents, formulas and egress. */
import './helpers.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { emptyEnvironment, type Environment, type StepConfig, type Workflow } from '../src/types.js';
import type { AgentEvent, AgentProvider, AgentRequest } from '../src/agents/types.js';

const engine = await import('../src/engine/engine.js');
const runs = await import('../src/store/runs.js');
const { createWorkflow } = await import('../src/store/workflows.js');
const { codexProvider, codexConfig } = await import('../src/agents/codex.js');
const { opencodeProvider, opencodeConfig } = await import('../src/agents/opencode.js');
const { grokProvider } = await import('../src/agents/grok.js');
const { claudeProvider } = await import('../src/agents/claude.js');
const { customArgs } = await import('../src/agents/custom.js');
const { parseDefinition } = await import('../src/formula.js');
const { currentAllowList } = await import('../src/egress.js');

const fixtures = path.join(import.meta.dirname, 'fixtures');

function workflowWith(steps: StepConfig[], environment: Environment = emptyEnvironment()): Workflow {
  return createWorkflow({ name: `agents-${Math.random()}`, definition: { triggers: [], environment, notifications: [], steps } });
}

async function runToRest(workflow: Workflow) {
  const run = engine.startRun(workflow, {});
  await engine.waitForIdle();
  return runs.getRun(run.id)!;
}

function request(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return { workflow: workflowWith([]), prompt: 'Do it', cwd: '/workspaces/run', instructions: '', access: 'full', params: {}, ...overrides };
}

function parse(provider: AgentProvider, lines: unknown[]): AgentEvent[] {
  const parser = provider.parser();
  const events = lines.flatMap((line) => parser.line(typeof line === 'string' ? line : JSON.stringify(line)));
  return [...events, ...parser.end('')];
}

test('Claude Code: access levels map to permission modes, the old permissionMode setting still wins', async () => {
  const args = (await claudeProvider.command(request({ access: 'edit' }))).args;
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  const legacy = (await claudeProvider.command(request({ params: { permissionMode: 'plan' } }))).args;
  assert.equal(legacy[legacy.indexOf('--permission-mode') + 1], 'plan');
});

test('Codex: prompt on stdin, resume as a subcommand, sandbox by access level', async () => {
  const fresh = await codexProvider.command(request({ instructions: 'Outputs go in /outputs/1.' }));
  assert.deepEqual(fresh.args, ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-']);
  assert.equal(fresh.input, 'Outputs go in /outputs/1.\n\nDo it');
  const resumed = await codexProvider.command(request({ access: 'read-only', resumeSessionId: 'thread-9', model: 'gpt-5-codex' }));
  assert.deepEqual(resumed.args, ['exec', '--sandbox', 'read-only', 'resume', 'thread-9', '--json', '--skip-git-repo-check', '--model', 'gpt-5-codex', '-']);
});

test('Codex: JSONL events become agent events, a failed turn is an error', () => {
  const events = parse(codexProvider, [
    { type: 'thread.started', thread_id: 't1' },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls' } },
    { type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'a.txt', exit_code: 2, status: 'failed' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Hello' } },
    { type: 'turn.completed', usage: {} },
  ]);
  assert.deepEqual(events, [
    { kind: 'session', id: 't1' },
    { kind: 'tool', tool: 'shell', input: { command: 'ls' } },
    { kind: 'tool_result', output: 'a.txt', isError: true },
    { kind: 'text', text: 'Hello' },
    { kind: 'result', text: 'Hello', isError: false, turns: 1 },
  ]);
  assert.deepEqual(parse(codexProvider, [{ type: 'turn.failed', error: { message: 'quota' } }]).at(-1), { kind: 'result', text: 'quota', isError: true, turns: 0 });
});

test('Codex and OpenCode configs carry the MCP servers with ${NAME} filled in', () => {
  const environment = { ...emptyEnvironment(), env: { REGION: 'eu' }, mcpServers: { docs: { command: 'npx', args: ['docs-mcp', '--region', '${REGION}'] }, api: { type: 'http', url: 'https://mcp.example.com', headers: { 'X-Region': '${REGION}' } } } };
  const workflow = workflowWith([], environment);
  const toml = codexConfig(workflow);
  assert.match(toml, /\[mcp_servers\."docs"\]\ncommand = "npx"\nargs = \["docs-mcp", "--region", "eu"\]/);
  assert.match(toml, /\[mcp_servers\."api"\]\nurl = "https:\/\/mcp.example.com"\nhttp_headers = \{ "X-Region" = "eu" \}/);
  const mcp = opencodeConfig(workflow).mcp as Record<string, any>;
  assert.deepEqual(mcp.docs, { type: 'local', command: ['npx', 'docs-mcp', '--region', 'eu'], environment: {}, enabled: true });
  assert.equal(mcp.api.type, 'remote');
});

test('OpenCode: permissions per process, events with the session id, errors fail the block', async () => {
  const command = await opencodeProvider.command(request({ access: 'edit', resumeSessionId: 'ses_1', model: 'anthropic/claude-sonnet' }));
  assert.deepEqual(command.args, ['run', '--format', 'json', '--session', 'ses_1', '--model', 'anthropic/claude-sonnet', 'Do it']);
  assert.equal(JSON.parse(command.env!.OPENCODE_PERMISSION).bash, 'deny');

  const events = parse(opencodeProvider, [
    { type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } },
    { type: 'tool_use', sessionID: 'ses_1', part: { tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'x' } } },
    { type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'Finished' } },
    { type: 'step_finish', sessionID: 'ses_1', part: { reason: 'stop', cost: 0.02 } },
  ]);
  assert.deepEqual(events, [
    { kind: 'session', id: 'ses_1' },
    { kind: 'tool', tool: 'bash', input: { command: 'ls' } },
    { kind: 'tool_result', output: 'x', isError: false },
    { kind: 'text', text: 'Finished' },
    { kind: 'result', text: 'Finished', isError: false, costUsd: 0.02, turns: 1 },
  ]);
  const failed = parse(opencodeProvider, [{ type: 'error', sessionID: 'ses_2', error: { name: 'APIError', data: { message: 'invalid token' } } }]);
  assert.deepEqual(failed.at(-1), { kind: 'result', text: 'invalid token', isError: true, costUsd: 0, turns: 0 });
});

test('Grok: streamed text chunks are joined into one message, the session comes with the end event', async () => {
  const command = await grokProvider.command(request({ instructions: 'Use the output folder.' }));
  assert.ok(command.args.includes('--always-approve'));
  assert.equal(command.args[command.args.indexOf('--rules') + 1], 'Use the output folder.');

  const events = parse(grokProvider, [
    { type: 'text', text: 'Hel' },
    { type: 'text', text: 'lo' },
    { type: 'tool_call', name: 'bash', input: { command: 'ls' } },
    { type: 'tool_call_update', status: 'completed', output: 'a.txt' },
    { type: 'text', text: 'Done' },
    { type: 'end', sessionId: 'g-1', num_turns: 2 },
  ]);
  assert.deepEqual(events, [
    { kind: 'text', text: 'Hello' },
    { kind: 'tool', tool: 'bash', input: { command: 'ls' } },
    { kind: 'tool_result', output: 'a.txt', isError: false },
    { kind: 'text', text: 'Done' },
    { kind: 'session', id: 'g-1' },
    { kind: 'result', text: 'Done', isError: false, turns: 2, costUsd: undefined },
  ]);
});

test('custom agent arguments: placeholders are filled, an argument with an empty value is left out', () => {
  assert.deepEqual(customArgs(['run', '--model={{model}}', '{{ prompt }}', '--resume', '{{session}}'], { prompt: 'Hi', model: '', instructions: '', cwd: '/w', session: '' }), ['run', 'Hi', '--resume']);
});

test('a Codex block runs, writes its config, and the next Codex block continues the thread', async () => {
  const environment = { ...emptyEnvironment(), memory: [{ path: 'CLAUDE.md', content: 'Use pnpm.' }], skills: [{ name: 'review', content: '---\nname: review\n---\nReview.' }] };
  const workflow = workflowWith(
    [
      { id: 'plan', type: 'agent', with: { provider: 'codex', prompt: 'Plan it' } },
      { id: 'build', type: 'agent', with: { provider: 'codex', prompt: 'Build it', mentionOutputDir: false } },
    ],
    environment,
  );
  const run = await runToRest(workflow);
  assert.equal(run.status, 'succeeded', run.error);
  assert.deepEqual(run.context.agentSessions?.codex, { id: 'thread-1', dir: run.workspace });
  assert.equal((run.context.steps.build.output as any).result, 'Done (resumed)');
  assert.equal((run.context.steps.plan.output as any).agent, 'codex');
  assert.equal(run.context.claudeSessionId, undefined, 'a Codex thread is not a Claude session');

  const call = JSON.parse(readFileSync(path.join(run.workspace, 'codex-call.json'), 'utf8'));
  assert.ok(call.args.includes('resume'));
  assert.equal(readFileSync(path.join(call.codexHome, 'AGENTS.md'), 'utf8'), 'Use pnpm.');
  assert.match(readFileSync(path.join(call.codexHome, 'skills/review/SKILL.md'), 'utf8'), /Review/);
  assert.match(readFileSync(path.join(run.workspace, 'codex-output.txt'), 'utf8'), /^Files meant for the user[\s\S]*Plan it\nBuild it\n$/);

  const logged = runs.listEvents(run.id);
  assert.ok(logged.some((event) => event.type === 'agent_tool' && event.data.tool === 'shell'));
  assert.ok(logged.some((event) => event.type === 'agent_text' && event.data.agent === 'codex' && event.data.text === 'Done'));
});

test('a failed Codex turn fails the block with its message', async () => {
  const run = await runToRest(workflowWith([{ id: 'c', type: 'agent', with: { provider: 'codex', prompt: 'FAIL now' } }]));
  assert.equal(run.status, 'failed');
  assert.match(run.error!, /Codex could not do it/);
});

test('Claude and Codex blocks in one run keep their own conversations', async () => {
  const run = await runToRest(
    workflowWith([
      { id: 'a', type: 'agent', with: { prompt: 'Claude first' } },
      { id: 'b', type: 'agent', with: { provider: 'codex', prompt: 'Codex next' } },
      { id: 'c', type: 'claude', with: { prompt: 'Claude again' } },
    ]),
  );
  assert.equal(run.status, 'succeeded', run.error);
  assert.equal((run.context.steps.c.output as any).result, 'Done (resumed)');
  assert.deepEqual(Object.keys(run.context.agentSessions ?? {}).sort(), ['claude', 'codex']);
});

test('a custom agent from the formula runs with the prompt on stdin and plain text output', async () => {
  const definition = parseDefinition({
    environment: { agents: [{ name: 'mine', command: path.join(fixtures, 'fake-agent.sh'), args: ['{{model}}'], egress: ['api.mine.example'] }] },
    steps: [{ id: 'work', type: 'agent', with: { provider: 'mine', prompt: 'Fix it', model: 'big', mentionOutputDir: false } }],
  });
  const run = await runToRest(createWorkflow({ name: 'custom-agent', definition }));
  assert.equal(run.status, 'succeeded', run.error);
  assert.equal((run.context.steps.work.output as any).result, 'Working with model big\nAll done');
  assert.equal(readFileSync(path.join(run.workspace, 'custom-output.txt'), 'utf8'), 'custom agent got: Fix it\n');
  assert.ok(currentAllowList().includes('api.mine.example'));
});

test('formulas: unknown agents and custom agents named like a built-in one are refused', () => {
  assert.throws(() => parseDefinition({ steps: [{ id: 'a', type: 'agent', with: { provider: 'nope', prompt: 'x' } }] }), /agent "nope", which is neither built in/);
  assert.throws(() => parseDefinition({ environment: { agents: [{ name: 'codex', command: 'x' }] } }), /taken by the built-in agent/);
  assert.throws(() => parseDefinition({ environment: { agents: [{ name: 'x', command: 'x', output: 'xml' }] } }), /output of agent "x" must be one of/);
  // A templated agent name is only known during the run.
  parseDefinition({ steps: [{ id: 'a', type: 'agent', with: { provider: '{{trigger.agent}}', prompt: 'x' } }] });
  assert.equal(parseDefinition({}).environment.agents, undefined, 'formulas without custom agents stay as they were');
});

test('the egress allow list gets the hosts of the agents enabled workflows use', () => {
  workflowWith([{ id: 'a', type: 'agent', with: { provider: 'grok', prompt: 'x' } }]);
  assert.ok(currentAllowList().includes('api.x.ai'));
});
