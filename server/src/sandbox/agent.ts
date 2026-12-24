/**
 * Runs processes as the unprivileged agent user.
 *
 * Everything the coding agents, workflow commands and the web shell execute goes through
 * this module. Two rules keep the server's own secrets away from the agent:
 *  1. Processes get a clean environment built here, never `process.env`.
 *  2. Processes run with the agent uid/gid when the container provides one.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { config } from '../config.js';
import { gitIdentityEnv } from '../git-identity.js';
import { getSecret } from '../store/secrets.js';
import type { Workflow } from '../types.js';
import { agentHomeEnv } from '../agents/index.js';

/** Per-workflow directory inside the agent home: Claude config, memory, MCP and runtime files. */
export function workflowHome(workflowId: string): string {
  return path.join(config.agentHome, 'workflows', workflowId);
}

export function claudeConfigDir(workflowId: string): string {
  return path.join(workflowHome(workflowId), 'claude');
}

/** uid/gid options for `spawn`. Empty in development, where no separate agent user exists. */
export function agentIdentity(): { uid?: number; gid?: number } {
  return config.agentUid === undefined ? {} : { uid: config.agentUid, gid: config.agentGid ?? config.agentUid };
}

/**
 * Command line for an interactive login shell of the agent user.
 *
 * The terminal library cannot drop supplementary groups when it switches
 * user, so in the container the shell is started through `setpriv`, which
 * switches uid and gid, clears all groups and then replaces itself with bash.
 */
export function agentShellCommand(): { file: string; args: string[] } {
  if (config.agentUid === undefined) return { file: '/bin/bash', args: ['-l'] };
  const uid = String(config.agentUid);
  const gid = String(config.agentGid ?? config.agentUid);
  return { file: 'setpriv', args: ['--reuid', uid, '--regid', gid, '--clear-groups', '/bin/bash', '-l'] };
}

/**
 * Name of the variable that carries the sandbox PATH into login shells.
 * `/etc/profile` resets PATH there; `docker/profile.d/autoworker-path.sh` restores it from this.
 */
export const SANDBOX_PATH_VARIABLE = 'AUTOWORKER_SANDBOX_PATH';

/**
 * PATH of every sandbox process. The mise shims come first, so `node`,
 * `python` and so on resolve to the version the workflow's formula asks for
 * and only fall back to the tools in the image when the formula names none.
 */
function sandboxPath(): string {
  const miseShims = path.join(config.agentHome, '.local/share/mise/shims');
  return [miseShims, path.join(config.agentHome, '.local/bin'), process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'].join(':');
}

/** Environment without any workflow specifics. Used for housekeeping commands and the web shell outside a run. */
export function baseEnv(): Record<string, string> {
  const sandboxPathValue = sandboxPath();
  return {
    ...proxyEnv([]),
    HOME: config.agentHome,
    USER: 'agent',
    SHELL: '/bin/bash',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
    // The image is immutable; the agent CLIs must not try to update themselves.
    DISABLE_AUTOUPDATER: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    PATH: sandboxPathValue,
    [SANDBOX_PATH_VARIABLE]: sandboxPathValue,
    // The commit author from Settings, so commits Claude makes are the user's.
    ...gitIdentityEnv(),
  };
}

/**
 * When the gateway is deployed, the sandbox has no direct route to the
 * internet. These variables send its traffic through the gateway's proxy,
 * which enforces the allow list. `directHosts` (the workflow's service
 * containers) are reached without the proxy.
 */
function proxyEnv(directHosts: string[]): Record<string, string> {
  if (!config.egressProxy) return {};
  const noProxy = ['localhost', '127.0.0.1', ...directHosts].join(',');
  return {
    HTTP_PROXY: config.egressProxy,
    HTTPS_PROXY: config.egressProxy,
    http_proxy: config.egressProxy,
    https_proxy: config.egressProxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // Lets Node.js programs (fetch, npm scripts) use the variables above.
    NODE_USE_ENV_PROXY: '1',
  };
}

/**
 * The environment Claude, commands and the web shell see for a workflow:
 * the formula's variables plus the secrets the formula explicitly exposes.
 */
export function workflowEnv(workflow: Workflow): Record<string, string> {
  const { env, secrets, services } = workflow.definition.environment;
  const exposedSecrets: Record<string, string> = {};
  for (const name of secrets) {
    const value = getSecret(name);
    if (value !== undefined) exposedSecrets[name] = value;
  }
  return {
    ...baseEnv(),
    ...proxyEnv(services.map((service) => service.name)),
    // Each agent CLI's config directory for this workflow (CLAUDE_CONFIG_DIR, CODEX_HOME, ...).
    ...agentHomeEnv(workflow),
    MISE_GLOBAL_CONFIG_FILE: path.join(workflowHome(workflow.id), 'mise.toml'),
    MISE_YES: '1',
    ...env,
    ...exposedSecrets,
  };
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Written to the process's stdin. */
  input?: string | Buffer;
  /** Called with each chunk of stdout or stderr as it arrives. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  signal?: AbortSignal;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Keeps memory bounded when a command is very chatty. */
const MAX_CAPTURE = 2_000_000;

/** Runs a command as the agent user and resolves when it exits. Never rejects on a non-zero exit code. */
export function agentExec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? config.agentHome,
      env: options.env ?? baseEnv(),
      ...agentIdentity(),
      // Own process group, so cancelling a run also stops everything the command started.
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk;
      options.onOutput?.(chunk, 'stdout');
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk;
      options.onOutput?.(chunk, 'stderr');
    });

    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {
        // The process group is already gone.
      }
    };
    options.signal?.addEventListener('abort', kill, { once: true });
    if (options.signal?.aborted) kill();

    child.on('error', reject);
    child.on('close', (code, killedBy) => {
      options.signal?.removeEventListener('abort', kill);
      resolve({ code: code ?? (killedBy ? 128 : 1), stdout, stderr });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

/** Like `agentExec` but throws with the command's error output when it fails. */
export async function agentExecOrThrow(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const result = await agentExec(command, args, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-2000);
    throw new Error(`${command} ${args[0] ?? ''} failed with exit code ${result.code}: ${detail}`);
  }
  return result;
}

/** Creates a directory owned by the agent user. */
export async function agentMkdir(dir: string): Promise<void> {
  await agentExecOrThrow('mkdir', ['-p', dir], { cwd: '/' });
}

/** Writes a file owned by the agent user, creating parent directories. */
export async function agentWriteFile(file: string, content: string | Buffer): Promise<void> {
  await agentExecOrThrow('sh', ['-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', file], { cwd: '/', input: content });
}

/** Reads a file with the agent user's permissions. Returns undefined when it does not exist. */
export async function agentReadFile(file: string): Promise<string | undefined> {
  const result = await agentExec('cat', [file], { cwd: '/' });
  return result.code === 0 ? result.stdout : undefined;
}
