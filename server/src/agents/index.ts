/** Registry of the coding agents a "Run agent" block can use. See docs/AGENTS.md. */
import type { Workflow, WorkflowDefinition } from '../types.js';
import { claudeProvider } from './claude.js';
import { codexProvider } from './codex.js';
import { customProvider } from './custom.js';
import { grokProvider } from './grok.js';
import { opencodeProvider } from './opencode.js';
import type { AgentProvider } from './types.js';

export const builtinAgents: AgentProvider[] = [claudeProvider, codexProvider, opencodeProvider, grokProvider];
export const DEFAULT_AGENT = claudeProvider.id;

export function builtinAgent(id: string): AgentProvider | undefined {
  return builtinAgents.find((agent) => agent.id === id);
}

/** The agent a workflow means by `name`: one it defines itself, else a built-in one. */
export function resolveAgent(definition: WorkflowDefinition, name: string): AgentProvider | undefined {
  const custom = definition.environment.agents?.find((agent) => agent.name === name);
  return custom ? customProvider(custom) : builtinAgent(name);
}

/** Block types that run an agent. `claude` is the type from before blocks could pick their agent. */
export const AGENT_STEP_TYPES = ['agent', 'claude'];

/** Agent names the blocks of a workflow use. A templated name that cannot be known before the run is left out. */
export function agentNamesUsedBy(definition: WorkflowDefinition): string[] {
  const names = definition.steps.filter((step) => AGENT_STEP_TYPES.includes(step.type)).map((step) => String(step.with.provider || DEFAULT_AGENT));
  return [...new Set(names.filter((name) => !name.includes('{{')))];
}

export function agentsUsedBy(definition: WorkflowDefinition): AgentProvider[] {
  return agentNamesUsedBy(definition).flatMap((name) => resolveAgent(definition, name) ?? []);
}

/** Variables that give every built-in agent the workflow's own config directory, for runs and the web shell. */
export function agentHomeEnv(workflow: Workflow): Record<string, string> {
  return Object.assign({}, ...builtinAgents.map((agent) => agent.homeEnv(workflow)));
}

/** Writes the config files of the agents the workflow uses, before its first block runs. */
export async function prepareAgents(workflow: Workflow): Promise<void> {
  for (const agent of agentsUsedBy(workflow.definition)) await agent.prepare?.(workflow);
}

/** Hosts the agents of a workflow need to reach, added to the egress allow list. */
export function agentEgressHosts(definition: WorkflowDefinition): string[] {
  return agentsUsedBy(definition).flatMap((agent) => agent.egressHosts);
}
