/**
 * The contract between the "Run agent" block and a coding agent CLI.
 *
 * The block knows nothing about a particular CLI. It asks the provider for a
 * command line, runs it in the sandbox, and hands every line of output to the
 * provider's parser, which turns it into neutral `AgentEvent`s. Adding an
 * agent means writing one provider file and registering it in `index.ts`.
 * See docs/AGENTS.md.
 */
import type { Workflow } from '../types.js';

/** How much a block lets the agent do without asking. Each provider maps this onto its own flags. */
export type AgentAccess = 'full' | 'edit' | 'read-only';
export const AGENT_ACCESS: AgentAccess[] = ['full', 'edit', 'read-only'];

/** Everything a provider needs to build the command line for one start of a block. */
export interface AgentRequest {
  workflow: Workflow;
  prompt: string;
  /** Folder the agent works in. */
  cwd: string;
  /** Extra system instructions, e.g. where the output folder is. Empty when there are none. */
  instructions: string;
  /** Conversation to continue, when the provider supports it and the block asks for it. */
  resumeSessionId?: string;
  model?: string;
  access: AgentAccess;
  /** Provider specific settings of the block, already rendered (allowedTools, maxTurns, permissionMode). */
  params: Record<string, unknown>;
}

export interface AgentCommand {
  command: string;
  args: string[];
  /** Added on top of the workflow environment for this process only. */
  env?: Record<string, string>;
  /** Written to the process's stdin, for CLIs that read the prompt from there. */
  input?: string;
}

/** What the run log records, independent of the CLI that produced it. */
export type AgentEvent =
  | { kind: 'session'; id: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; tool: string; input?: unknown }
  | { kind: 'tool_result'; output: string; isError?: boolean }
  | { kind: 'result'; text?: string; isError?: boolean; costUsd?: number; turns?: number }
  /** A line that is not part of the protocol, shown as plain output. */
  | { kind: 'output'; text: string };

/** Reads the output of one process. Created fresh for every start of a block. */
export interface AgentParser {
  /** Called with each complete line of stdout. */
  line(line: string): AgentEvent[];
  /** Called once when the process has exited, for output that only makes sense at the end. */
  end(stdout: string): AgentEvent[];
}

export interface AgentProvider {
  /** Name used in formulas: `provider: codex`. */
  id: string;
  title: string;
  description: string;
  /** Environment variables the CLI reads its credentials from, shown in the UI and docs. */
  authVariables: string[];
  /** Hosts the CLI must reach. Added to the egress allow list of workflows that use it. */
  egressHosts: string[];
  /** Whether a later block can continue the conversation of an earlier one. */
  supportsResume: boolean;
  /**
   * Variables that point the CLI at the workflow's own config directory, so
   * workflows never share memory or credentials. Also set in the web shell.
   */
  homeEnv(workflow: Workflow): Record<string, string>;
  /** Writes the CLI's config (instructions, MCP servers, skills) before a run. Optional. */
  prepare?(workflow: Workflow): Promise<void>;
  command(request: AgentRequest): AgentCommand | Promise<AgentCommand>;
  parser(): AgentParser;
}

/** Splits a provider's `model` setting: empty means the CLI's own default. */
export function optionalArg(flag: string, value: string | undefined): string[] {
  return value ? [flag, value] : [];
}

/** Parses a line as JSON, or returns undefined for anything that is not a JSON object. */
export function parseJsonLine(line: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Tool output is cut, so one chatty command cannot flood the run log. */
export function clip(value: unknown, length = 4000): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > length ? `${text.slice(0, length)}…` : text;
}
