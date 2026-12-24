/**
 * Agents a formula brings itself (`environment.agents`): any CLI that takes a
 * prompt and works in the current folder. Its output is read as plain text,
 * or with the parser of a built-in agent when the CLI speaks the same format
 * (several CLIs copy Claude Code's stream-json). See docs/AGENTS.md.
 */
import type { CustomAgentSpec } from '../types.js';
import { claudeProvider } from './claude.js';
import { codexProvider } from './codex.js';
import { opencodeProvider } from './opencode.js';
import type { AgentEvent, AgentParser, AgentProvider, AgentRequest } from './types.js';

export const CUSTOM_OUTPUT_FORMATS = ['text', 'claude-stream-json', 'codex-json', 'opencode-json'] as const;

/** Prints each line as it comes; the whole output becomes the agent's message and result. */
function textParser(): AgentParser {
  return {
    line: (line): AgentEvent[] => [{ kind: 'output', text: line }],
    end: (stdout): AgentEvent[] => {
      const text = stdout.trim();
      return [...(text ? [{ kind: 'text', text } as AgentEvent] : []), { kind: 'result', text }];
    },
  };
}

const PARSERS: Record<CustomAgentSpec['output'], () => AgentParser> = {
  text: textParser,
  'claude-stream-json': claudeProvider.parser,
  'codex-json': codexProvider.parser,
  'opencode-json': opencodeProvider.parser,
};

/**
 * Fills `{{prompt}}`, `{{model}}`, `{{instructions}}`, `{{cwd}}` and `{{session}}` into one argument.
 * An argument that uses a value which is empty is left out, so `--model={{model}}` disappears without a model.
 */
export function customArgs(args: string[], values: Record<string, string>): string[] {
  return args.flatMap((arg) => {
    let empty = false;
    const filled = arg.replace(/\{\{\s*(prompt|model|instructions|cwd|session)\s*\}\}/g, (_, name: string) => {
      if (!values[name]) empty = true;
      return values[name] ?? '';
    });
    return empty ? [] : [filled];
  });
}

export function customProvider(spec: CustomAgentSpec): AgentProvider {
  const usesPromptArg = spec.args.some((arg) => /\{\{\s*prompt\s*\}\}/.test(arg));
  const usesInstructions = spec.args.some((arg) => /\{\{\s*instructions\s*\}\}/.test(arg));
  return {
    id: spec.name,
    title: spec.title ?? spec.name,
    description: `Custom agent: ${spec.command}`,
    authVariables: [],
    egressHosts: spec.egress,
    supportsResume: spec.args.some((arg) => /\{\{\s*session\s*\}\}/.test(arg)),
    homeEnv: () => ({}),
    command(request: AgentRequest) {
      // Instructions the CLI has no place for go in front of the prompt.
      const prompt = request.instructions && !usesInstructions ? `${request.instructions}\n\n${request.prompt}` : request.prompt;
      const values = { prompt, model: request.model ?? '', instructions: request.instructions, cwd: request.cwd, session: request.resumeSessionId ?? '' };
      return { command: spec.command, args: customArgs(spec.args, values), env: spec.env, ...(!usesPromptArg && { input: prompt }) };
    },
    parser: PARSERS[spec.output],
  };
}
