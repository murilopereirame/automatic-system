/**
 * Pieces every non-Claude provider needs: one instructions text from the
 * workflow's memory, and the MCP servers with `${NAME}` references filled in.
 *
 * The memory files of a formula are kept in the Claude config directory (see
 * sandbox/environment.ts), where Claude and the person in the web shell may
 * edit them. Other agents get a copy of the standing instructions in the file
 * name they read, written fresh before every run.
 */
import path from 'node:path';
import { agentReadFile, claudeConfigDir, workflowEnv } from '../sandbox/agent.js';
import type { Workflow } from '../types.js';

/** Standing instructions for agents that read AGENTS.md: the formula's AGENTS.md, else CLAUDE.md as it is on disk now. */
export async function standingInstructions(workflow: Workflow): Promise<string> {
  const { memory } = workflow.definition.environment;
  const agentsFile = memory.find((file) => file.path === 'AGENTS.md');
  if (agentsFile) return agentsFile.content;
  const onDisk = await agentReadFile(path.join(claudeConfigDir(workflow.id), 'CLAUDE.md'));
  return onDisk ?? memory.find((file) => file.path === 'CLAUDE.md')?.content ?? '';
}

/** Replaces `${NAME}` with the workflow's variables and exposed secrets, the way Claude Code reads .mcp.json. */
function expand(value: unknown, variables: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(/\$\{(\w+)\}/g, (match, name: string) => variables[name] ?? match);
  if (Array.isArray(value)) return value.map((item) => expand(item, variables));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, variables)]));
  return value;
}

/** One MCP server of the formula, in the neutral shape providers translate from. */
export interface McpServer {
  name: string;
  /** stdio servers */
  command?: string;
  args: string[];
  env: Record<string, string>;
  /** http / sse servers */
  url?: string;
  headers: Record<string, string>;
}

/** The formula's `mcpServers` (Claude Code's .mcp.json shape), expanded and normalised. */
export function mcpServers(workflow: Workflow): McpServer[] {
  const variables = workflowEnv(workflow);
  return Object.entries(workflow.definition.environment.mcpServers).map(([name, raw]) => {
    const server = (expand(raw, variables) ?? {}) as Record<string, any>;
    const strings = (value: unknown) => Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).map(([key, item]) => [key, String(item)]));
    return {
      name,
      command: server.command ? String(server.command) : undefined,
      args: Array.isArray(server.args) ? server.args.map(String) : [],
      env: strings(server.env),
      url: server.url ? String(server.url) : undefined,
      headers: strings(server.headers),
    };
  });
}
