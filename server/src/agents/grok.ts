/**
 * Grok Build, xAI's coding agent CLI, run with
 * `grok -p <prompt> --output-format streaming-json`. It prints one JSON event
 * per line (text, thought, tool_call, tool_call_update, usage, end, error);
 * `end` is last and carries the session id. Text arrives in chunks, which are
 * joined into one message per stretch of text.
 *
 * Each workflow gets its own GROK_HOME (login, settings, sessions). Standing
 * instructions and the output folder note are passed with `--rules`.
 */
import path from 'node:path';
import { config } from '../config.js';
import { workflowHome } from '../sandbox/agent.js';
import { standingInstructions } from './shared.js';
import { clip, optionalArg, parseJsonLine, type AgentEvent, type AgentProvider } from './types.js';

const textOf = (event: Record<string, any>): string => String(event.text ?? event.content?.text ?? event.content ?? event.delta ?? '');

export const grokProvider: AgentProvider = {
  id: 'grok',
  title: 'Grok Build',
  description: "xAI's Grok Build CLI.",
  authVariables: ['XAI_API_KEY'],
  egressHosts: ['api.x.ai', 'x.ai', 'accounts.x.ai'],
  supportsResume: true,
  homeEnv: (workflow) => ({ GROK_HOME: path.join(workflowHome(workflow.id), 'grok') }),
  async command({ workflow, prompt, cwd, instructions, resumeSessionId, model, access }) {
    const rules = [await standingInstructions(workflow), instructions].filter(Boolean).join('\n\n');
    const args = ['-p', prompt, '--output-format', 'streaming-json', '--no-auto-update', '--cwd', cwd];
    args.push(...optionalArg('--model', model), ...optionalArg('--resume', resumeSessionId), ...optionalArg('--rules', rules));
    if (access === 'full') args.push('--always-approve');
    return { command: config.agentBins.grok, args };
  },
  parser() {
    let pending = '';
    let last = '';
    let failure: string | undefined;
    let turns = 0;
    let costUsd: number | undefined;
    const flush = (): AgentEvent[] => {
      if (!pending.trim()) return [];
      last = pending;
      pending = '';
      return [{ kind: 'text', text: last }];
    };
    return {
      line(line) {
        const event = parseJsonLine(line);
        if (!event) return [...flush(), { kind: 'output', text: line }];
        if (event.type === 'text') {
          pending += textOf(event);
          return [];
        }
        if (event.type === 'thought' || event.type === 'usage' || event.type === 'plan' || event.type === 'available_commands') return [];
        const events = flush();
        if (event.type === 'tool_call') events.push({ kind: 'tool', tool: String(event.name ?? event.title ?? event.kind ?? 'tool'), input: event.input ?? event.rawInput ?? event.arguments });
        if (event.type === 'tool_call_update' && (event.status === 'completed' || event.status === 'failed')) {
          events.push({ kind: 'tool_result', output: clip(event.output ?? event.rawOutput ?? event.content ?? ''), isError: event.status === 'failed' });
        }
        if (event.type === 'error') failure = String(event.message ?? 'Grok reported an error');
        if (event.type === 'end') {
          const session = event.sessionId ?? event.session_id;
          if (session) events.push({ kind: 'session', id: String(session) });
          turns = Number(event.num_turns ?? event.numTurns ?? 0) || turns;
          const cost = event.total_cost_usd ?? event.costUsd ?? event.cost;
          if (typeof cost === 'number') costUsd = cost;
        }
        return events;
      },
      end: () => [...flush(), { kind: 'result', text: failure ?? last, isError: failure !== undefined, turns, costUsd }],
    };
  },
};
