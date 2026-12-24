/**
 * OpenCode, run with `opencode run --format json`, which prints one JSON event
 * per line (step_start, text, tool_use, step_finish, error), each with the
 * session id.
 *
 * Each workflow gets its own OPENCODE_CONFIG_DIR holding opencode.json (MCP
 * servers, standing instructions) and skills/. Access levels are passed per
 * process as OPENCODE_PERMISSION. OpenCode talks to many model providers:
 * pick one with `model: provider/model` and allow its host in the network
 * section of the workflow.
 */
import path from 'node:path';
import { config } from '../config.js';
import { agentMkdir, agentWriteFile, workflowHome } from '../sandbox/agent.js';
import type { Workflow } from '../types.js';
import { mcpServers, standingInstructions } from './shared.js';
import { clip, optionalArg, parseJsonLine, type AgentAccess, type AgentProvider } from './types.js';

export function opencodeHome(workflowId: string): string {
  return path.join(workflowHome(workflowId), 'opencode');
}

const PERMISSIONS: Record<AgentAccess, Record<string, string>> = {
  full: { edit: 'allow', bash: 'allow', webfetch: 'allow', external_directory: 'allow' },
  edit: { edit: 'allow', bash: 'deny', webfetch: 'allow' },
  'read-only': { edit: 'deny', bash: 'deny', webfetch: 'allow' },
};

/** opencode.json for a workflow: its MCP servers in OpenCode's shape and the standing instructions file. */
export function opencodeConfig(workflow: Workflow): Record<string, unknown> {
  const mcp = Object.fromEntries(
    mcpServers(workflow).map((server) => [
      server.name,
      server.url ? { type: 'remote', url: server.url, headers: server.headers, enabled: true } : { type: 'local', command: [server.command ?? '', ...server.args], environment: server.env, enabled: true },
    ]),
  );
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    instructions: [path.join(opencodeHome(workflow.id), 'instructions.md')],
    mcp,
  };
}

export const opencodeProvider: AgentProvider = {
  id: 'opencode',
  title: 'OpenCode',
  description: 'The OpenCode CLI, with any model provider it supports (model: provider/model).',
  authVariables: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'XAI_API_KEY', '…'],
  egressHosts: ['models.dev', 'opencode.ai'],
  supportsResume: true,
  homeEnv: (workflow) => ({ OPENCODE_CONFIG_DIR: opencodeHome(workflow.id) }),
  async prepare(workflow) {
    const home = opencodeHome(workflow.id);
    await agentMkdir(home);
    await agentWriteFile(path.join(home, 'instructions.md'), await standingInstructions(workflow));
    await agentWriteFile(path.join(home, 'opencode.json'), JSON.stringify(opencodeConfig(workflow), null, 2));
    for (const skill of workflow.definition.environment.skills) {
      await agentWriteFile(path.join(home, 'skills', skill.name, 'SKILL.md'), skill.content);
    }
  },
  command({ prompt, instructions, resumeSessionId, model, access }) {
    const args = ['run', '--format', 'json', ...optionalArg('--session', resumeSessionId), ...optionalArg('--model', model), ...(access === 'full' ? ['--auto'] : [])];
    args.push(instructions ? `${instructions}\n\n${prompt}` : prompt);
    return { command: config.agentBins.opencode, args, env: { OPENCODE_PERMISSION: JSON.stringify(PERMISSIONS[access]) } };
  },
  parser() {
    let session: string | undefined;
    const texts: string[] = [];
    let failure: string | undefined;
    let costUsd = 0;
    let turns = 0;
    return {
      line(line) {
        const event = parseJsonLine(line);
        if (!event) return [{ kind: 'output', text: line }];
        const events: ReturnType<ReturnType<AgentProvider['parser']>['line']> = [];
        if (event.sessionID && event.sessionID !== session) {
          session = String(event.sessionID);
          events.push({ kind: 'session', id: session });
        }
        const part = event.part ?? {};
        if (event.type === 'text' && part.text) {
          texts.push(String(part.text));
          events.push({ kind: 'text', text: String(part.text) });
        } else if (event.type === 'tool_use') {
          // OpenCode reports a tool once it has finished, with its input and output together.
          const state = part.state ?? {};
          events.push({ kind: 'tool', tool: String(part.tool ?? 'tool'), input: state.input });
          events.push({ kind: 'tool_result', output: clip(state.output ?? state.error ?? ''), isError: state.status === 'error' });
        } else if (event.type === 'step_finish') {
          turns += 1;
          if (typeof part.cost === 'number') costUsd += part.cost;
        } else if (event.type === 'error') {
          failure = String(event.error?.data?.message ?? event.error?.name ?? 'OpenCode reported an error');
        }
        return events;
      },
      end: () => [{ kind: 'result', text: failure ?? texts.at(-1) ?? '', isError: failure !== undefined, costUsd, turns }],
    };
  },
};
