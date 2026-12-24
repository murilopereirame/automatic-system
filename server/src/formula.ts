/**
 * Formulas: the portable YAML form of a workflow.
 *
 * A formula contains the triggers, the inputs of a manual run, the blocks and the whole environment
 * (runtimes, MCP servers, agent memory, custom agents, environment variables, mounts) and
 * the notification webhooks, and when the files of a run are cleaned up.
 * Secret values are never part of a formula, only their names.
 */
import YAML from 'yaml';
import { builtinAgent, builtinAgents } from './agents/index.js';
import { CUSTOM_OUTPUT_FORMATS } from './agents/custom.js';
import { config } from './config.js';
import { errorMessage, HttpError } from './errors.js';
import { checkExpression } from './expression.js';
import { END_OF_RUN } from './steps/condition.js';
import { parseInputs } from './inputs.js';
import { getStepType } from './steps/index.js';
import type { HistoryEntry, WorkflowInput } from './store/workflows.js';
import { getTriggerType } from './triggers/index.js';
import { CLEANUP_WHEN, cleanupPolicy, emptyEnvironment, SCOPE_NAMES, type CleanupPolicy, type CustomAgentSpec, type Environment, type FlowLayout, type NodePosition, type MemoryFile, type NotificationWebhook, type ServiceSpec, type SkillSpec, type StepConfig, type TriggerConfig, type VersionSource, type Workflow, type WorkflowDefinition, type WorkflowVersion } from './types.js';

export const FORMULA_API_VERSION = 'autoworker/v1';

function invalid(message: string): never {
  throw new HttpError(400, `Invalid workflow: ${message}`);
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) invalid(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function asArray(value: unknown, what: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(`${what} must be a list`);
  return value;
}

function parseEnvironment(input: unknown): Environment {
  const raw = asObject(input, 'environment');
  const environment = emptyEnvironment();

  environment.runtimes = asArray(raw.runtimes, 'environment.runtimes').map((item) => {
    const runtime = asObject(item, 'a runtime');
    if (!runtime.name) invalid('every runtime needs a name');
    return { name: String(runtime.name), version: String(runtime.version ?? 'latest') };
  });
  environment.mcpServers = asObject(raw.mcpServers, 'environment.mcpServers');
  environment.memory = asArray(raw.memory, 'environment.memory').map((item) => {
    const file = asObject(item, 'a memory file');
    if (!file.path) invalid('every memory file needs a path');
    return { path: String(file.path), content: String(file.content ?? '') };
  });
  environment.skills = asArray(raw.skills, 'environment.skills').map((item) => {
    const skill = asObject(item, 'a skill');
    const name = String(skill.name ?? '');
    if (!/^[\w-]+$/.test(name)) invalid(`skill name "${name}" may only contain letters, digits, "_" and "-"`);
    return { name, content: String(skill.content ?? '') };
  });
  environment.services = asArray(raw.services, 'environment.services').map((item) => {
    const service = asObject(item, 'a service');
    const name = String(service.name ?? '');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) invalid(`service name "${name}" must be a lowercase host name`);
    if (!service.image) invalid(`service "${name}" needs an image`);
    const ports = asArray(service.ports, `ports of service "${name}"`).map(Number);
    if (ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) invalid(`service "${name}" has an invalid port`);
    const env = Object.entries(asObject(service.env, `env of service "${name}"`)).map(([key, value]) => [key, String(value)]);
    if (service.forwardToLocalhost !== undefined && typeof service.forwardToLocalhost !== 'boolean') invalid(`forwardToLocalhost of service "${name}" must be true or false`);
    return {
      name,
      image: String(service.image),
      ports,
      env: Object.fromEntries(env),
      command: service.command ? String(service.command) : undefined,
      // Only written when set, so formulas of services without a forward stay as they were.
      ...(service.forwardToLocalhost === true && { forwardToLocalhost: true }),
    };
  });
  checkForwardPorts(environment.services);
  environment.network = { allow: asArray(asObject(raw.network, 'environment.network').allow, 'environment.network.allow').map(String) };
  environment.env = Object.fromEntries(Object.entries(asObject(raw.env, 'environment.env')).map(([key, value]) => [key, String(value)]));
  environment.secrets = asArray(raw.secrets, 'environment.secrets').map(String);
  environment.mounts = asArray(raw.mounts, 'environment.mounts').map((item) => {
    const mount = asObject(item, 'a mount');
    if (!mount.source || !mount.target) invalid('every mount needs a source and a target');
    return { source: String(mount.source), target: String(mount.target), readOnly: mount.readOnly === true };
  });
  const agents = parseAgents(raw.agents);
  if (agents.length) environment.agents = agents;
  return environment;
}

/** Reads `environment.agents`: agent CLIs the formula defines itself (see docs/AGENTS.md). */
function parseAgents(input: unknown): CustomAgentSpec[] {
  const names = new Set<string>();
  return asArray(input, 'environment.agents').map((item) => {
    const agent = asObject(item, 'an agent');
    const name = String(agent.name ?? '');
    if (!/^[\w-]+$/.test(name)) invalid(`agent name "${name}" may only contain letters, digits, "_" and "-"`);
    if (builtinAgent(name)) invalid(`agent name "${name}" is taken by the built-in agent`);
    if (names.has(name)) invalid(`agent "${name}" is defined more than once`);
    names.add(name);
    if (!agent.command) invalid(`agent "${name}" needs a command`);
    const output = String(agent.output ?? 'text');
    if (!(CUSTOM_OUTPUT_FORMATS as readonly string[]).includes(output)) invalid(`output of agent "${name}" must be one of ${CUSTOM_OUTPUT_FORMATS.join(', ')}`);
    return {
      name,
      ...(agent.title ? { title: String(agent.title) } : {}),
      command: String(agent.command),
      args: asArray(agent.args, `args of agent "${name}"`).map(String),
      output: output as CustomAgentSpec['output'],
      env: Object.fromEntries(Object.entries(asObject(agent.env, `env of agent "${name}"`)).map(([key, value]) => [key, String(value)])),
      egress: asArray(agent.egress, `egress of agent "${name}"`).map(String),
    };
  });
}

/**
 * A localhost forward takes a port on the container's loopback interface
 * (see sandbox/forwards.ts). It cannot be the server's own port, and two
 * services of one workflow cannot both claim the same port.
 */
function checkForwardPorts(services: ServiceSpec[]): void {
  const claimed = new Map<number, string>();
  for (const service of services.filter((entry) => entry.forwardToLocalhost)) {
    for (const port of service.ports) {
      if (port === config.port) invalid(`service "${service.name}" cannot forward port ${port} to localhost: the Auto Worker server listens there`);
      const other = claimed.get(port);
      if (other !== undefined && other !== service.name) invalid(`services "${other}" and "${service.name}" both forward port ${port} to localhost`);
      claimed.set(port, service.name);
    }
  }
}

function parseNotifications(input: unknown): NotificationWebhook[] {
  return asArray(input, 'notifications').map((item, index) => {
    const raw = asObject(item, 'a notification webhook');
    if (!raw.url) invalid('every notification webhook needs a url');
    const headers = Object.entries(asObject(raw.headers, 'notification headers')).map(([key, value]) => [key, String(value)]);
    return {
      name: String(raw.name ?? `webhook_${index + 1}`),
      url: String(raw.url),
      method: String(raw.method ?? 'POST').toUpperCase(),
      headers: Object.fromEntries(headers),
      body: String(raw.body ?? ''),
    };
  });
}

function checkCondition(expression: string, where: string): void {
  try {
    checkExpression(expression, SCOPE_NAMES);
  } catch (error) {
    invalid(`${where}: ${errorMessage(error)}`);
  }
}

/** Checks the settings that only make sense once all blocks are known: expressions and the blocks a condition continues with. */
function checkStepSettings(step: StepConfig, ids: Set<string>, agents: Set<string>): void {
  if (step.if !== undefined) checkCondition(step.if, `"if" of step "${step.id}"`);
  for (const field of getStepType(step.type)!.fields) {
    const value = step.with[field.key];
    if (value === undefined || value === null || value === '') continue;
    if (field.type === 'expression') checkCondition(String(value), `"${field.key}" of step "${step.id}"`);
    if (field.type === 'agent' && !String(value).includes('{{') && !builtinAgent(String(value)) && !agents.has(String(value))) {
      invalid(`step "${step.id}" uses agent "${value}", which is neither built in (${builtinAgents.map((agent) => agent.id).join(', ')}) nor defined in environment.agents`);
    }
    if (field.type === 'target' && value !== END_OF_RUN) {
      if (value === step.id) invalid(`"${field.key}" of step "${step.id}" points at the step itself`);
      if (!ids.has(String(value))) invalid(`"${field.key}" of step "${step.id}" names "${value}", which is not a step. Use a step id or "${END_OF_RUN}"`);
    }
  }
}

function parseSteps(input: unknown, environment: Environment): StepConfig[] {
  const agents = new Set((environment.agents ?? []).map((agent) => agent.name));
  const ids = new Set<string>();
  const steps = asArray(input, 'steps').map((item, index): StepConfig => {
    const raw = asObject(item, `step ${index + 1}`);
    const type = String(raw.type ?? '');
    if (!getStepType(type)) invalid(`step ${index + 1} has unknown type "${type}"`);
    const id = String(raw.id ?? `${type}_${index + 1}`);
    if (!/^[\w-]+$/.test(id)) invalid(`step id "${id}" may only contain letters, digits, "_" and "-"`);
    if (ids.has(id)) invalid(`step id "${id}" is used more than once`);
    ids.add(id);
    const condition = raw.if === undefined || raw.if === null || String(raw.if).trim() === '' ? undefined : String(raw.if);
    return {
      id,
      type,
      name: raw.name ? String(raw.name) : undefined,
      ...(condition !== undefined && { if: condition }),
      ...(raw.pauseBefore === true && { pauseBefore: true }),
      with: asObject(raw.with, `settings of step "${id}"`),
    };
  });
  for (const step of steps) checkStepSettings(step, ids, agents);
  return steps;
}

/**
 * Reads the `triggers` list. Formulas written before a workflow could have
 * several triggers have a single `trigger` object instead, which is read as a
 * list of one. The old `manual` type is dropped: "Run now" always works.
 */
function parseTriggers(raw: Record<string, unknown>): TriggerConfig[] {
  const items = raw.triggers !== undefined ? asArray(raw.triggers, 'triggers') : raw.trigger ? [raw.trigger] : [];
  const triggers: TriggerConfig[] = [];
  const ids = new Set<string>();
  for (const item of items) {
    const trigger = asObject(item, 'a trigger');
    const type = String(trigger.type ?? 'manual');
    if (type === 'manual') continue;
    if (!getTriggerType(type)) invalid(`unknown trigger type "${type}"`);
    const id = String(trigger.id ?? (ids.has(type) ? `${type}_${triggers.length + 1}` : type));
    if (!/^[\w-]+$/.test(id)) invalid(`trigger id "${id}" may only contain letters, digits, "_" and "-"`);
    if (ids.has(id)) invalid(`trigger id "${id}" is used more than once`);
    ids.add(id);
    triggers.push({ id, type, with: asObject(trigger.with, `settings of trigger "${id}"`) });
  }
  return triggers;
}

/** Reads `cleanup`. Leaving it out means the files stay until someone cleans them up. */
function parseCleanup(input: unknown): CleanupPolicy {
  const raw = asObject(input, 'cleanup');
  const when = raw.when ?? 'never';
  if (!CLEANUP_WHEN.includes(when as CleanupPolicy['when'])) invalid(`cleanup.when must be one of ${CLEANUP_WHEN.join(', ')}`);
  return { when: when as CleanupPolicy['when'] };
}

/** Longest node key a layout may hold: `step:` plus a block id. */
const MAX_LAYOUT_KEY = 200;

/** Reads the optional `layout`: node positions from the flow editor. Empty or missing means automatic layout. */
function parseLayout(input: unknown): FlowLayout | undefined {
  if (input === undefined || input === null) return undefined;
  const positions = asObject(asObject(input, 'layout').positions, 'layout.positions');
  const clean: Record<string, NodePosition> = {};
  for (const [key, value] of Object.entries(positions)) {
    if (key.length > MAX_LAYOUT_KEY) invalid(`layout key "${key.slice(0, 40)}…" is too long`);
    const point = asObject(value, `layout position of "${key}"`);
    const x = Number(point.x);
    const y = Number(point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) invalid(`layout position of "${key}" needs numbers x and y`);
    clean[key] = { x: Math.round(x), y: Math.round(y) };
  }
  return Object.keys(clean).length ? { positions: clean } : undefined;
}

/** Validates untrusted input (API body or parsed YAML) and returns a clean definition. */
export function parseDefinition(input: unknown): WorkflowDefinition {
  const raw = asObject(input, 'the workflow');
  const environment = parseEnvironment(raw.environment);
  return {
    triggers: parseTriggers(raw),
    inputs: parseInputs(raw.inputs),
    environment,
    notifications: parseNotifications(raw.notifications),
    steps: parseSteps(raw.steps, environment),
    cleanup: parseCleanup(raw.cleanup),
    ...optional('layout', parseLayout(raw.layout)),
  };
}

/** `{ [key]: value }` when there is a value, else nothing, so absent fields stay absent. */
function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

const VERSION_SOURCES: VersionSource[] = ['created', 'edited', 'imported', 'restored'];

/** Reads the optional `history` list: the earlier versions of the workflow, oldest first. */
function parseHistory(input: unknown): HistoryEntry[] {
  const entries = asArray(input, 'history').map((item, index): HistoryEntry => {
    const raw = asObject(item, `history entry ${index + 1}`);
    const version = Number(raw.version);
    if (!Number.isInteger(version) || version < 1) invalid(`history entry ${index + 1} needs a version number of 1 or more`);
    if (!raw.name) invalid(`version ${version} in the history needs a name`);
    let definition: WorkflowDefinition;
    try {
      definition = parseDefinition(raw.definition);
    } catch (error) {
      invalid(`version ${version} in the history: ${errorMessage(error).replace(/^Invalid workflow: /, '')}`);
    }
    const source = VERSION_SOURCES.includes(raw.source as VersionSource) ? (raw.source as VersionSource) : 'edited';
    const restoredFrom = raw.restoredFrom === undefined || raw.restoredFrom === null ? undefined : Number(raw.restoredFrom);
    return {
      version,
      name: String(raw.name),
      description: String(raw.description ?? ''),
      enabled: raw.enabled !== false,
      definition,
      message: String(raw.message ?? ''),
      source,
      ...(restoredFrom !== undefined && { restoredFrom }),
      createdAt: raw.createdAt ? String(raw.createdAt) : new Date().toISOString(),
    };
  });
  entries.sort((left, right) => left.version - right.version);
  entries.forEach((entry, index) => index > 0 && entry.version === entries[index - 1].version && invalid(`version ${entry.version} is in the history more than once`));
  return entries;
}

/** What a formula describes: the workflow, and the earlier versions it carries, if any. */
export interface ParsedFormula extends WorkflowInput {
  history: HistoryEntry[];
}

/** Parses a formula YAML document into what is needed to create or update a workflow. */
export function parseFormula(source: string): ParsedFormula {
  let document: unknown;
  try {
    document = YAML.parse(source);
  } catch (error) {
    throw new HttpError(400, `The formula is not valid YAML: ${(error as Error).message}`);
  }
  const raw = asObject(document, 'the formula');
  if (raw.apiVersion !== FORMULA_API_VERSION || raw.kind !== 'Formula') {
    throw new HttpError(400, `Not a formula: expected apiVersion "${FORMULA_API_VERSION}" and kind "Formula"`);
  }
  const metadata = asObject(raw.metadata, 'metadata');
  if (!metadata.name) invalid('metadata.name is required');
  return {
    name: String(metadata.name),
    description: String(metadata.description ?? ''),
    enabled: metadata.enabled !== false,
    definition: parseDefinition(raw),
    history: parseHistory(raw.history),
  };
}

export interface FormulaOptions {
  /** Memory and skills as they are on disk right now, instead of as they were saved. */
  memory?: MemoryFile[];
  skills?: SkillSpec[];
  /** Earlier versions to include under `history`, so an import can recreate them. */
  history?: WorkflowVersion[];
}

/** Serialises a workflow as a formula. */
export function toFormula(workflow: Workflow, options: FormulaOptions = {}): string {
  const { triggers, inputs = [], environment, notifications, steps } = workflow.definition;
  const document = {
    apiVersion: FORMULA_API_VERSION,
    kind: 'Formula',
    // `version` is for people reading the file. An import numbers versions itself (see docs/VERSIONING.md).
    metadata: { name: workflow.name, description: workflow.description, enabled: workflow.enabled, ...(workflow.version > 0 && { version: workflow.version }) },
    triggers,
    inputs,
    environment: { ...environment, memory: options.memory ?? environment.memory, skills: options.skills ?? environment.skills },
    notifications,
    cleanup: cleanupPolicy(workflow.definition),
    steps,
    ...optional('layout', workflow.definition.layout),
    ...(options.history?.length && {
      history: [...options.history]
        .sort((left, right) => left.version - right.version)
        .map(({ version, createdAt, source, restoredFrom, message, name, description, enabled, definition }) => ({
          version,
          createdAt,
          source,
          ...(restoredFrom !== undefined && { restoredFrom }),
          message,
          name,
          description,
          enabled,
          definition,
        })),
    }),
  };
  return YAML.stringify(document, { lineWidth: 0 });
}
