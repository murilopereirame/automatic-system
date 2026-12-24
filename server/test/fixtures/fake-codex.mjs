#!/usr/bin/env node
/**
 * Stand-in for `codex exec --json` in tests. Reads the prompt from stdin,
 * appends it to codex-output.txt and prints the JSONL events Codex prints.
 * Records its arguments and CODEX_HOME so tests can check the command line.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const resumed = args.includes('resume') ? args[args.indexOf('resume') + 1] : null;
const threadId = resumed ?? 'thread-1';
const emit = (event) => console.log(JSON.stringify(event));
writeFileSync('codex-call.json', JSON.stringify({ args, codexHome: process.env.CODEX_HOME }));

emit({ type: 'thread.started', thread_id: threadId });
emit({ type: 'turn.started' });
if (prompt.includes('FAIL')) {
  emit({ type: 'turn.failed', error: { message: 'Codex could not do it' } });
  process.exit(1);
}
appendFileSync('codex-output.txt', `${prompt}\n`);
emit({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'Thinking' } });
emit({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', status: 'in_progress' } });
emit({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: 'codex-output.txt\n', exit_code: 0, status: 'completed' } });
emit({ type: 'item.completed', item: { id: 'item_2', type: 'file_change', changes: [{ path: 'codex-output.txt', kind: 'update' }], status: 'completed' } });
emit({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: `Done${resumed ? ' (resumed)' : ''}` } });
emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
