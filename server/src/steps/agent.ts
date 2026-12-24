/**
 * The "Run agent" block: gives a coding agent CLI (Claude Code, Codex,
 * OpenCode, Grok or one the formula defines) a prompt and lets it work in the
 * workspace. What the agent says and does is recorded on the run as neutral
 * `agent_*` events, whatever CLI produced them. The CLI specifics live in
 * agents/; see docs/AGENTS.md.
 *
 * Formulas from before blocks could pick their agent use the type `claude`,
 * which is the same block with Claude Code as the default agent.
 */
import { AGENT_ACCESS, type AgentAccess, type AgentEvent, type AgentProvider } from '../agents/types.js';
import { AGENT_STEP_TYPES, DEFAULT_AGENT, resolveAgent } from '../agents/index.js';
import { OUTPUT_DIR_VARIABLE, runOutputDir } from '../sandbox/outputs.js';
import { renderString } from '../template.js';
import type { RunContext } from '../types.js';
import { blockCwd, cwdField, flag, text, type StepRuntime, type StepType } from './types.js';

/** Tells the agent where files meant for the user go, so they do not end up in the repository. */
export function outputDirInstructions(runId: string): string {
  return [
    `Files meant for the user rather than for the repository (screenshots, reports, logs, exported data, build artifacts) go in the output folder ${runOutputDir(runId)}, also available as the ${OUTPUT_DIR_VARIABLE} environment variable.`,
    'The user downloads them from the run page. The folder is outside the git repository, so nothing in it is committed.',
  ].join(' ');
}

/** Where the prompt of an agent block came from. Logged with the prompt, so the run shows why it differs from the workflow. */
export type PromptSource = 'edited before run' | 'reviewer feedback' | 'edited for this run' | 'workflow';

/**
 * The prompt this start of the block sends, first match wins:
 *  1. the prompt a person confirmed when the run paused before this block (used once)
 *  2. the comment of a rejected approval that sent the run back here (used once)
 *  3. the prompt a person set for this block on the run page (a template, kept for the run)
 *  4. the prompt configured in the workflow
 * With `consume`, the one-time prompts (1 and 2) are removed from the run once read.
 * The preview of a paused block reads without consuming. See docs/PAUSE_BEFORE.md.
 */
export function resolvePrompt(runtime: Pick<StepRuntime, 'context' | 'params' | 'scope' | 'step'>, consume: boolean): { prompt: string; source: PromptSource } {
  const { context, params, scope, step } = runtime;
  const once = context.promptOnce?.[step.id];
  if (once !== undefined) {
    if (consume) {
      delete context.promptOnce![step.id];
      // The person saw the feedback prompt at the pause and replaced it, so the feedback is used up too.
      delete context.feedback;
    }
    return { prompt: once, source: 'edited before run' };
  }
  if (context.feedback) {
    const feedback = context.feedback;
    if (consume) delete context.feedback;
    return { prompt: `A human reviewed your work and asked for changes before continuing. Address this feedback:\n\n${feedback}`, source: 'reviewer feedback' };
  }
  const override = context.promptOverrides?.[step.id];
  if (override !== undefined) return { prompt: renderString(override, scope), source: 'edited for this run' };
  return { prompt: text(params, 'prompt'), source: 'workflow' };
}

/** The conversation of this agent a block in `cwd` can continue. Runs from before agents could be picked kept Claude's at the top level. */
function earlierSession(context: RunContext, agent: string, defaultDir: string): { id: string; dir: string } | undefined {
  const session = context.agentSessions?.[agent];
  if (session) return session;
  if (agent === 'claude' && context.claudeSessionId) {
    // Sessions from before the folder was recorded were always in the default working directory.
    return { id: context.claudeSessionId, dir: context.claudeSessionDir ?? defaultDir };
  }
  return undefined;
}

function rememberSession(context: RunContext, agent: string, id: string, dir: string): void {
  context.agentSessions = { ...context.agentSessions, [agent]: { id, dir } };
  if (agent === 'claude') {
    context.claudeSessionId = id;
    context.claudeSessionDir = dir;
  }
}

/** The agent this block runs, or a clear error naming what is available. */
function blockAgent(runtime: StepRuntime): AgentProvider {
  const name = text(runtime.params, 'provider', DEFAULT_AGENT);
  const agent = resolveAgent(runtime.workflow.definition, name);
  if (!agent) throw new Error(`Unknown agent "${name}". Use a built-in agent or add it to the workflow's environment.agents.`);
  return agent;
}

function accessLevel(params: Record<string, unknown>): AgentAccess {
  const access = text(params, 'access', 'full') as AgentAccess;
  if (!AGENT_ACCESS.includes(access)) throw new Error(`Access "${access}" must be one of ${AGENT_ACCESS.join(', ')}`);
  return access;
}

/** Writes one neutral agent event to the run log, or remembers the conversation it names. */
function record(event: AgentEvent, runtime: StepRuntime, agent: AgentProvider, cwd: string): void {
  switch (event.kind) {
    case 'session':
      return rememberSession(runtime.context, agent.id, event.id, cwd);
    case 'text':
      return runtime.log('agent_text', { agent: agent.id, text: event.text });
    case 'tool':
      return runtime.log('agent_tool', { agent: agent.id, tool: event.tool, input: event.input });
    case 'tool_result':
      return runtime.log('agent_tool_result', { agent: agent.id, output: event.output, isError: event.isError === true });
    case 'output':
      return runtime.log('output', { text: event.text });
    case 'result':
      return;
  }
}

function makeAgentStep(type: string, title: string, description: string, legacy: boolean): StepType {
  return {
    type,
    title,
    description,
    ...(legacy && { legacy: true }),
    fields: [
      {
        key: 'provider',
        label: 'Agent',
        type: 'agent',
        default: DEFAULT_AGENT,
        help: 'The coding agent CLI that does the work. Agents the workflow defines itself (Environment tab) are listed too. Its credentials come from the secrets you expose, e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY or XAI_API_KEY.',
      },
      {
        key: 'prompt',
        label: 'Prompt',
        type: 'textarea',
        default: 'Implement the following task.\n\n{{trigger.task.name}}\n{{trigger.task.url}}\n\n{{trigger.task.description}}',
        help: 'Use {{trigger...}} and {{steps.<id>.output...}} to insert values from the run.',
      },
      { key: 'continueSession', label: "Continue this agent's earlier conversation", type: 'boolean', default: true },
      {
        key: 'mentionOutputDir',
        label: 'Tell the agent about the output folder',
        type: 'boolean',
        default: true,
        help: "Adds a note to the agent's instructions: files meant for you (screenshots, reports, artifacts) go in the run's output folder, which you download from the run page.",
      },
      { key: 'model', label: 'Model', type: 'text', placeholder: "The agent's default model", help: 'As the agent names it, e.g. claude-opus-5-5, gpt-5-codex, grok-code, or provider/model for OpenCode.' },
      {
        key: 'access',
        label: 'Access',
        type: 'select',
        options: AGENT_ACCESS,
        default: 'full',
        help: 'full: edits files and runs commands without asking (the container is the sandbox). edit: edits files, no commands. read-only: plans and reads. Each agent applies this with its own permission settings.',
      },
      { key: 'allowedTools', label: 'Allowed tools (Claude Code)', type: 'text', placeholder: 'All tools', help: 'Comma separated, e.g. Read,Edit,Bash(npm test:*)' },
      { key: 'maxTurns', label: 'Maximum turns (Claude Code)', type: 'number' },
      {
        ...cwdField,
        help: `${cwdField.help} An agent keeps one conversation per folder: to continue a conversation, run its blocks in the same folder (with several repositories, use "." and tell the agent which folder to work in).`,
      },
    ],
    preview(runtime) {
      return resolvePrompt(runtime, false);
    },
    async execute(runtime) {
      const agent = blockAgent(runtime);
      const { prompt, source } = resolvePrompt(runtime, true);
      if (!prompt) throw new Error('No prompt configured');
      const cwd = blockCwd(runtime);
      runtime.log('agent_prompt', { agent: agent.id, prompt, source });

      let resumeSessionId: string | undefined;
      const earlier = flag(runtime.params, 'continueSession', true) ? earlierSession(runtime.context, agent.id, runtime.workdir) : undefined;
      if (earlier && agent.supportsResume) {
        if (earlier.dir === cwd) resumeSessionId = earlier.id;
        else runtime.log('agent_new_session', { agent: agent.id, reason: 'The earlier conversation belongs to another folder, so this block starts a new one.' });
      }

      const command = await agent.command({
        workflow: runtime.workflow,
        prompt,
        cwd,
        instructions: flag(runtime.params, 'mentionOutputDir', true) ? outputDirInstructions(runtime.run.id) : '',
        resumeSessionId,
        model: text(runtime.params, 'model') || undefined,
        access: accessLevel(runtime.params),
        params: runtime.params,
      });

      const parser = agent.parser();
      let final: Extract<AgentEvent, { kind: 'result' }> | undefined;
      const handle = (events: AgentEvent[]) => {
        for (const event of events) {
          if (event.kind === 'result') final = event;
          record(event, runtime, agent, cwd);
        }
      };
      let pending = '';
      const handleLine = (line: string) => line.trim() && handle(parser.line(line));

      const result = await runtime.exec(command.command, command.args, {
        cwd,
        env: command.env,
        input: command.input,
        quiet: true,
        onOutput: (chunk, stream) => {
          if (stream === 'stderr') return runtime.log('output', { text: chunk, stream });
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          lines.forEach(handleLine);
        },
      });
      handleLine(pending);
      handle(parser.end(result.stdout));

      if (result.code !== 0 || final?.isError) {
        throw new Error(final?.text || `${agent.title} exited with code ${result.code}: ${result.stderr.trim().slice(-1000)}`);
      }
      return {
        output: {
          agent: agent.id,
          result: final?.text ?? '',
          sessionId: runtime.context.agentSessions?.[agent.id]?.id,
          costUsd: final?.costUsd,
          turns: final?.turns,
        },
      };
    },
  };
}

export const agentStep = makeAgentStep(
  'agent',
  'Run agent',
  'Gives a coding agent (Claude Code, Codex, OpenCode, Grok or your own) a prompt and lets it work in the workspace. Its messages and tool calls are recorded on the run.',
  false,
);

/** Formulas from before blocks could pick their agent. Same block, not offered for new blocks. */
export const claudeStep = makeAgentStep('claude', 'Run agent', 'Same as "Run agent". Blocks of this older type default to Claude Code.', true);

/** Whether a block runs an agent, and so has a prompt that can be edited on the run page. */
export function isAgentStep(type: string): boolean {
  return AGENT_STEP_TYPES.includes(type);
}
