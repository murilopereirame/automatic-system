/**
 * OpenAI Codex CLI, run with `codex exec --json`, which prints one JSON event
 * per line (thread.started, item.started, item.completed, turn.completed,
 * turn.failed, error). The prompt goes in on stdin.
 *
 * Each workflow gets its own CODEX_HOME with AGENTS.md (standing
 * instructions), config.toml (MCP servers) and skills/.
 */
import path from 'node:path';
import { config } from '../config.js';
import { agentMkdir, agentWriteFile, workflowHome } from '../sandbox/agent.js';
import type { Workflow } from '../types.js';
import { mcpServers, standingInstructions } from './shared.js';
import { clip, optionalArg, parseJsonLine, type AgentEvent, type AgentProvider } from './types.js';

export function codexHome(workflowId: string): string {
  return path.join(workflowHome(workflowId), 'codex');
}

const toml = (value: unknown) => JSON.stringify(value);
const tomlTable = (record: Record<string, string>) => `{ ${Object.entries(record).map(([key, value]) => `${toml(key)} = ${toml(value)}`).join(', ')} }`;

/** The `[mcp_servers.<name>]` tables of config.toml. JSON strings are valid TOML basic strings. */
export function codexConfig(workflow: Workflow): string {
  const tables = mcpServers(workflow).map((server) => {
    const lines = [`[mcp_servers.${toml(server.name)}]`];
    if (server.url) {
      lines.push(`url = ${toml(server.url)}`);
      if (Object.keys(server.headers).length) lines.push(`http_headers = ${tomlTable(server.headers)}`);
    } else {
      lines.push(`command = ${toml(server.command ?? '')}`, `args = [${server.args.map(toml).join(', ')}]`);
      if (Object.keys(server.env).length) lines.push(`env = ${tomlTable(server.env)}`);
    }
    return lines.join('\n');
  });
  return ['# Written by Auto Worker before every run from the workflow formula. Edits here are replaced.', ...tables].join('\n\n') + '\n';
}

/** One completed or started item of `codex exec --json`, as run log events. */
function translateItem(phase: 'started' | 'completed', item: Record<string, any>): AgentEvent[] {
  switch (item.type) {
    case 'agent_message':
      return phase === 'completed' && item.text ? [{ kind: 'text', text: String(item.text) }] : [];
    case 'command_execution':
      if (phase === 'started') return [{ kind: 'tool', tool: 'shell', input: { command: item.command } }];
      return [{ kind: 'tool_result', output: clip(item.aggregated_output ?? ''), isError: item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0) }];
    case 'mcp_tool_call':
      if (phase === 'started') return [{ kind: 'tool', tool: `${item.server}.${item.tool}`, input: item.arguments }];
      return [{ kind: 'tool_result', output: clip(item.error ?? item.result ?? ''), isError: item.status === 'failed' }];
    case 'file_change':
      return phase === 'completed' ? [{ kind: 'tool', tool: 'edit', input: { changes: item.changes } }] : [];
    case 'web_search':
      return phase === 'completed' ? [{ kind: 'tool', tool: 'web_search', input: { query: item.query } }] : [];
    case 'error':
      return [{ kind: 'output', text: String(item.message ?? '') }];
    default:
      return [];
  }
}

export const codexProvider: AgentProvider = {
  id: 'codex',
  title: 'Codex',
  description: "OpenAI's Codex CLI.",
  authVariables: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  egressHosts: ['api.openai.com', 'chatgpt.com', 'auth.openai.com'],
  supportsResume: true,
  homeEnv: (workflow) => ({ CODEX_HOME: codexHome(workflow.id) }),
  async prepare(workflow) {
    const home = codexHome(workflow.id);
    await agentMkdir(home);
    await agentWriteFile(path.join(home, 'AGENTS.md'), await standingInstructions(workflow));
    await agentWriteFile(path.join(home, 'config.toml'), codexConfig(workflow));
    for (const skill of workflow.definition.environment.skills) {
      await agentWriteFile(path.join(home, 'skills', skill.name, 'SKILL.md'), skill.content);
    }
  },
  command({ prompt, instructions, resumeSessionId, model, access }) {
    // The container is the sandbox. Codex's own sandbox needs kernel features containers often lack,
    // so full access turns it off; the other levels ask Codex to enforce them.
    const sandbox = access === 'full' ? [] : ['--sandbox', access === 'edit' ? 'workspace-write' : 'read-only'];
    const bypass = access === 'full' ? ['--dangerously-bypass-approvals-and-sandbox'] : [];
    const resume = resumeSessionId ? ['resume', resumeSessionId] : [];
    const args = ['exec', ...sandbox, ...resume, '--json', '--skip-git-repo-check', ...bypass, ...optionalArg('--model', model), '-'];
    return { command: config.agentBins.codex, args, input: instructions ? `${instructions}\n\n${prompt}` : prompt };
  },
  parser() {
    let lastMessage = '';
    let failure: string | undefined;
    let turns = 0;
    return {
      line(line) {
        const event = parseJsonLine(line);
        if (!event) return [{ kind: 'output', text: line }];
        if (event.type === 'thread.started' && event.thread_id) return [{ kind: 'session', id: String(event.thread_id) }];
        if (event.type === 'turn.completed') turns += 1;
        if (event.type === 'turn.failed') failure = String(event.error?.message ?? 'Codex reported a failed turn');
        if (event.type === 'error') failure = String(event.message ?? 'Codex reported an error');
        if ((event.type === 'item.started' || event.type === 'item.completed') && event.item) {
          if (event.type === 'item.completed' && event.item.type === 'agent_message') lastMessage = String(event.item.text ?? '');
          return translateItem(event.type === 'item.started' ? 'started' : 'completed', event.item);
        }
        return [];
      },
      end: () => [{ kind: 'result', text: failure ?? lastMessage, isError: failure !== undefined, turns }],
    };
  },
};
