/**
 * Claude Code, run headlessly with `claude -p` and `--output-format stream-json`.
 * Memory, skills and the MCP config are written by sandbox/environment.ts,
 * because they are also what an exported formula reads back.
 */
import { config } from '../config.js';
import { mcpConfigPath } from '../sandbox/environment.js';
import { claudeConfigDir } from '../sandbox/agent.js';
import { clip, optionalArg, parseJsonLine, type AgentAccess, type AgentEvent, type AgentProvider } from './types.js';

const PERMISSION_MODES: Record<AgentAccess, string> = { full: 'bypassPermissions', edit: 'acceptEdits', 'read-only': 'plan' };

function translate(message: Record<string, any>): AgentEvent[] {
  const events: AgentEvent[] = [];
  if (message.session_id) events.push({ kind: 'session', id: String(message.session_id) });
  if (message.type === 'assistant') {
    for (const block of message.message?.content ?? []) {
      if (block.type === 'text' && block.text) events.push({ kind: 'text', text: block.text });
      if (block.type === 'tool_use') events.push({ kind: 'tool', tool: block.name, input: block.input });
    }
  } else if (message.type === 'user') {
    for (const block of message.message?.content ?? []) {
      if (block.type === 'tool_result') events.push({ kind: 'tool_result', output: clip(block.content), isError: block.is_error === true });
    }
  } else if (message.type === 'result') {
    events.push({ kind: 'result', text: message.result, isError: message.is_error === true, costUsd: message.total_cost_usd, turns: message.num_turns });
  }
  return events;
}

export const claudeProvider: AgentProvider = {
  id: 'claude',
  title: 'Claude Code',
  description: "Anthropic's Claude Code CLI.",
  authVariables: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  egressHosts: ['api.anthropic.com'],
  supportsResume: true,
  homeEnv: (workflow) => ({ CLAUDE_CONFIG_DIR: claudeConfigDir(workflow.id) }),
  command({ workflow, prompt, instructions, resumeSessionId, model, access, params }) {
    const text = (key: string) => (params[key] === undefined || params[key] === null ? '' : String(params[key]));
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    // `permissionMode` is the setting from before blocks were provider agnostic; it wins when set.
    args.push('--permission-mode', text('permissionMode') || PERMISSION_MODES[access]);
    args.push(...optionalArg('--model', model), ...optionalArg('--max-turns', text('maxTurns')), ...optionalArg('--allowedTools', text('allowedTools')));
    if (instructions) args.push('--append-system-prompt', instructions);
    if (Object.keys(workflow.definition.environment.mcpServers).length > 0) args.push('--mcp-config', mcpConfigPath(workflow.id));
    args.push(...optionalArg('--resume', resumeSessionId));
    return { command: config.agentBins.claude, args };
  },
  parser() {
    return {
      line: (line) => {
        const message = parseJsonLine(line);
        return message ? translate(message) : [{ kind: 'output', text: line }];
      },
      end: () => [],
    };
  },
};
