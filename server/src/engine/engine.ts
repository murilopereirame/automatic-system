/**
 * The workflow engine: executes the steps of a run one after another.
 *
 * A run is a small state machine persisted in the database:
 *
 *   queued -> running -> succeeded | failed | cancelled
 *                 |  ^
 *                 v  |   (approval block)
 *               waiting
 *
 * `run.stepIndex` always points at the step that is running, waiting for a
 * human, or that failed. That is what makes "retry" and "resume after
 * approval" simple: execution just continues from `stepIndex`.
 *
 * Steps normally run in list order. Conditions change that in two ways: a
 * step whose `if` is false is skipped, and a condition block can name the
 * step the run continues with (see `jump`).
 *
 * A block with `pauseBefore` stops the run before it starts, like an approval
 * block does after it ran (see docs/PAUSE_BEFORE.md).
 *
 * A run keeps its own copy of the workflow definition. `applyDefinition`
 * switches that copy to a newer one (see apply-definition.ts).
 *
 * A person can add values to an open run with `setRunValue`. Blocks that run
 * after that read them as `vars.<name>` (see run-values.ts).
 *
 * Once a run has ended, `cleanUpRun` deletes its files (see cleanup.ts), on
 * its own when the workflow's cleanup setting says so, or when a person asks.
 */
import { config } from '../config.js';
import { errorMessage } from '../errors.js';
import { sendNotification } from '../notify.js';
import { agentExec, agentMkdir, workflowEnv } from '../sandbox/agent.js';
import { prepareEnvironment } from '../sandbox/environment.js';
import { outputEnv, prepareOutputDir, runOutputDir } from '../sandbox/outputs.js';
import * as runs from '../store/runs.js';
import { getWorkflow } from '../store/workflows.js';
import { decideCondition, hasCondition, validateOverride } from '../condition-override.js';
import { evaluate, truthy } from '../expression.js';
import { END_OF_RUN } from '../steps/condition.js';
import { getStepType } from '../steps/index.js';
import { isAgentStep } from '../steps/agent.js';
import { planApply, type ApplyPlan } from './apply-definition.js';
import { cleansUpAutomatically, removeRunFiles } from './cleanup.js';
import { text, type StepRuntime } from '../steps/types.js';
import { listValues, withoutValue, withValue } from '../run-values.js';
import { renderDeep } from '../template.js';
import { MANUAL_TRIGGER, type Approval, type ApprovalKind, type Run, type SCOPE_NAMES, type StepConfig, type TriggerRef, type Workflow, type WorkflowDefinition } from '../types.js';

/**
 * A run that is executing right now: how to stop its current step, whether
 * that stop is a "skip this block", and a definition to switch to as soon as
 * the current step is done (a step is never changed while it runs).
 */
interface ActiveRun {
  /** The run object the engine executes and saves. Changes from outside while it runs (injected values, prompt edits) go here, or its next save would undo them. */
  run: Run;
  controller: AbortController;
  skipRequested: boolean;
  /** Set by `continueFrom` while a step runs: once the stopped step has let go, the run continues at this block id. */
  continueFromRequested?: string;
  pendingDefinition?: WorkflowDefinition;
  /** The workflow version `pendingDefinition` comes from, if it is one. */
  pendingVersion?: number;
}

const activeRuns = new Map<string, ActiveRun>();

const SKIPPED_BY_HAND = 'skipped by hand';

/** Cleanups that are deleting files right now, by run id. */
const cleanups = new Map<string, Promise<void>>();
/** Runs whose automatic cleanup is scheduled but has not started yet. Only `waitForIdle` needs it. */
const scheduledCleanups = new Set<string>();

/** Statuses of a run that has ended. Only those runs can be cleaned up. */
const ENDED = new Set<Run['status']>(['succeeded', 'failed', 'cancelled']);

const CLEANED_UP = 'The files of this run were cleaned up, so it cannot continue. Start a new run instead.';

/** Creates a run for a workflow and starts executing it in the background. */
export function startRun(workflow: Workflow, payload: Record<string, unknown>, triggeredBy: TriggerRef = MANUAL_TRIGGER): Run {
  const run = runs.createRun(workflow, config.workspacesDir, { trigger: payload, triggeredBy, steps: {} });
  runs.addEvent(run.id, null, 'triggered', { trigger: triggeredBy.type, triggerId: triggeredBy.id, payload });
  void executeRun(run.id);
  return run;
}

/** Runs steps from `run.stepIndex` until the run finishes, fails or has to wait for a human. */
export async function executeRun(runId: string): Promise<void> {
  const run = runs.getRun(runId);
  if (!run || activeRuns.has(runId)) return;

  const controller = new AbortController();
  const active: ActiveRun = { run, controller, skipRequested: false };
  activeRuns.set(runId, active);
  run.status = 'running';
  run.error = undefined;
  runs.saveRun(run);

  const prepare = (workflow: Workflow) => prepareEnvironment(workflow, (chunk) => runs.addEvent(run.id, null, 'output', { text: chunk }), controller.signal);
  try {
    let workflow = workflowForRun(run);
    await agentMkdir(run.workspace);
    await prepareOutputDir(run.id);
    await prepare(workflow);

    while (run.stepIndex < run.definition.steps.length) {
      const step = run.definition.steps[run.stepIndex];
      const next = await executeStep(run, workflow, step, controller.signal);
      if (next === 'paused') return;
      run.stepIndex = next;
      if (active.pendingDefinition) {
        const plan = switchDefinition(run, active.pendingDefinition, active.pendingVersion);
        active.pendingDefinition = undefined;
        active.pendingVersion = undefined;
        workflow = workflowForRun(run);
        if (plan.sections.includes('environment')) await prepare(workflow);
      }
      runs.saveRun(run);
    }
    finish(run, 'succeeded');
  } catch (error) {
    if (active.continueFromRequested !== undefined) {
      moveTo(run, active.continueFromRequested);
    } else if (active.skipRequested) {
      skipCurrentStep(run);
    } else if (controller.signal.aborted) {
      finish(run, 'cancelled', 'Cancelled');
    } else {
      finish(run, 'failed', errorMessage(error));
      void sendNotification(run, { title: `${run.workflowName}: run failed`, message: run.error ?? 'Run failed' });
    }
  } finally {
    activeRuns.delete(runId);
  }
  // The run stopped (waiting, failed, cancelled) before it could switch to a newer definition: switch now.
  if (active.pendingDefinition) applyToStoppedRun(run, active.pendingDefinition, active.pendingVersion);
  // The step that was running has been stopped and passed over, or the run was moved: carry on.
  if (active.skipRequested || active.continueFromRequested !== undefined) await executeRun(runId);
}

/** Executes one step. Returns the index of the step to continue with, or 'paused' when the run is now waiting for a human. */
async function executeStep(run: Run, workflow: Workflow, step: StepConfig, signal: AbortSignal): Promise<number | 'paused'> {
  const stepType = getStepType(step.type);
  if (!stepType) throw new Error(`Unknown block type "${step.type}"`);
  const scope = scopeFor(run);

  const skipReason = checkIf(run, step, scope);
  if (skipReason) {
    skip(run, step, skipReason);
    delete run.context.released;
    return run.stepIndex + 1;
  }

  const runtime = buildRuntime(run, workflow, step, scope, signal);
  if (step.pauseBefore && run.context.released !== step.id) return pauseBefore(run, step, stepType.preview?.(runtime) ?? {});
  delete run.context.released;

  markStarted(run, step);
  runs.addEvent(run.id, step.id, 'step_started', { type: step.type, name: step.name ?? stepType.title });
  const result = await stepType.execute(runtime);
  signal.throwIfAborted();

  if ('pause' in result) return waitForPerson(run, step, result.pause.message);

  run.context.steps[step.id] = { output: result.output ?? null };
  markEnded(run, step.id);
  runs.addEvent(run.id, step.id, 'step_finished', { output: result.output ?? null });
  return result.goTo ? jump(run, step, result.goTo) : run.stepIndex + 1;
}

/**
 * Checks the `if` of a block. Returns why the block is skipped, or undefined when it runs.
 * A person's override (see condition-override.ts) decides instead of the workflow's `if`,
 * except on a condition block: there the override is for its expression.
 */
function checkIf(run: Run, step: StepConfig, scope: Record<string, unknown>): string | undefined {
  if (!step.if?.trim()) return undefined;
  if (step.type === 'condition') return truthy(evaluate(step.if, scope)) ? undefined : `its condition is false: ${step.if}`;
  const decision = decideCondition(run.context, step, step.if, scope);
  if (decision.result) return undefined;
  return decision.source === 'branch' ? 'a person chose to skip it in this run' : `its condition is false: ${decision.expression}`;
}

/** Stops the run until a person answers in the UI (see `resolveApproval`). */
function waitForPerson(run: Run, step: StepConfig, message: string, kind: ApprovalKind = 'approval', data: Record<string, unknown> = {}): 'paused' {
  const approval = runs.createApproval(run.id, step.id, message, kind, data);
  run.status = 'waiting';
  runs.saveRun(run);
  runs.addEvent(run.id, step.id, 'approval_requested', { approvalId: approval.id, kind, message: approval.message });
  void sendNotification(run, { title: `${run.workflowName}: your action is needed`, message: approval.message });
  return 'paused';
}

/** Stops the run before `step` starts. `preview` is what the person checks, e.g. the prompt of a Claude block. */
function pauseBefore(run: Run, step: StepConfig, preview: Record<string, unknown>): 'paused' {
  const name = step.name ?? step.id;
  const message = typeof preview.prompt === 'string' ? `"${name}" is about to run. Check the prompt, change it if needed, and run the block.` : `"${name}" is about to run. Run it when you are ready.`;
  return waitForPerson(run, step, message, 'before_step', preview);
}

/** The values the current step can read. `previous` is the block right above it in the list. */
function scopeFor(run: Run): Record<(typeof SCOPE_NAMES)[number], unknown> {
  const context = run.context;
  const above = run.definition.steps[run.stepIndex - 1];
  return {
    trigger: context.trigger,
    triggeredBy: context.triggeredBy,
    steps: context.steps,
    previous: (above && context.steps[above.id]) ?? { output: null },
    run: { id: run.id, outputDir: runOutputDir(run.id) },
    repo: context.repo,
    repos: context.repos,
    vars: context.vars ?? {},
  };
}

/**
 * Records that a block starts (again) and saves the run, so the run page shows how long it has been
 * running. The timing is for people only: templates cannot read it (see docs/RUN_VIEW.md).
 */
function markStarted(run: Run, step: StepConfig): void {
  const timing = (run.context.timing ??= {});
  timing[step.id] = { startedAt: new Date().toISOString(), attempts: (timing[step.id]?.attempts ?? 0) + 1 };
  runs.saveRun(run);
}

/** Records that a block that started has ended: finished, answered, skipped while running, failed or cancelled. */
function markEnded(run: Run, stepId: string | undefined): void {
  const entry = stepId ? run.context.timing?.[stepId] : undefined;
  if (entry && !entry.endedAt) entry.endedAt = new Date().toISOString();
}

/** Records that the run passed over a step. Its output reads as empty from then on. */
function skip(run: Run, step: StepConfig, reason: string): void {
  run.context.steps[step.id] = { output: null, skipped: true };
  markEnded(run, step.id);
  runs.addEvent(run.id, step.id, 'step_skipped', { name: step.name ?? step.id, reason });
}

/**
 * Works out where the run continues after `step` asked to go to `target`: a
 * block id, or END_OF_RUN. Blocks that are jumped over are marked as skipped.
 * Going back to an earlier block is counted per step and limited by its
 * `maxRepeats` setting, so a condition that never becomes true fails the run
 * instead of looping forever.
 */
function jump(run: Run, step: StepConfig, target: string): number {
  const steps = run.definition.steps;
  const from = run.stepIndex;
  const to = target === END_OF_RUN ? steps.length : steps.findIndex((candidate) => candidate.id === target);
  if (to === -1) throw new Error(`Block "${target}" does not exist`);

  if (to <= from) {
    const limit = Number(text(step.with, 'maxRepeats', '3'));
    const repeats = (run.context.repeats ??= {});
    if ((repeats[step.id] ?? 0) >= limit) throw new Error(`"${step.name ?? step.id}" already went back ${limit} times. Giving up instead of looping forever.`);
    repeats[step.id] = (repeats[step.id] ?? 0) + 1;
  }
  for (const passed of steps.slice(from + 1, to)) skip(run, passed, `"${step.name ?? step.id}" continued with ${target === END_OF_RUN ? 'the end of the run' : `"${target}"`}`);
  return to;
}

function buildRuntime(run: Run, workflow: Workflow, step: StepConfig, scope: Record<string, unknown>, signal: AbortSignal): StepRuntime {
  const context = run.context;
  const log = (type: string, data: Record<string, unknown> = {}) => void runs.addEvent(run.id, step.id, type, data);

  return {
    run,
    workflow,
    step,
    context,
    scope,
    params: renderDeep(step.with, scope),
    workdir: context.workdir ?? run.workspace,
    signal,
    log,
    exec(command, args, options = {}) {
      if (!options.quiet) log('command', { command: [command, ...args].join(' ') });
      const logOutput = (text: string, stream: string) => log('output', { text, stream });
      return agentExec(command, args, {
        cwd: options.cwd ?? context.workdir ?? run.workspace,
        env: { ...workflowEnv(workflow), ...outputEnv(run.id), ...options.env },
        input: options.input,
        signal,
        onOutput: options.onOutput ?? (options.quiet ? undefined : logOutput),
      });
    },
  };
}

/** The workflow a run belongs to, pinned to the definition (and version) the run started with. */
function workflowForRun(run: Run): Workflow {
  const workflow = getWorkflow(run.workflowId);
  if (!workflow) throw new Error('The workflow of this run was deleted');
  return { ...workflow, definition: run.definition, version: run.workflowVersion ?? workflow.version };
}

function finish(run: Run, status: 'succeeded' | 'failed' | 'cancelled', error?: string): void {
  markEnded(run, run.definition.steps[run.stepIndex]?.id);
  run.status = status;
  run.error = error;
  runs.saveRun(run);
  runs.addEvent(run.id, null, 'run_finished', { status, error });
  // After the current call stack, so executeRun has let go of the run first.
  if (cleansUpAutomatically(run, status)) {
    scheduledCleanups.add(run.id);
    setImmediate(() => {
      scheduledCleanups.delete(run.id);
      void cleanUpRun(run.id, 'automatic').catch(() => {});
    });
  }
}

/**
 * Deletes the files of a run that has ended: its workspace and Claude's
 * conversation files (see cleanup.ts). The run and its log stay in the
 * history; it just cannot be retried any more. `reason` says who asked:
 * the workflow's cleanup setting, or a person.
 */
export function cleanUpRun(runId: string, reason: 'automatic' | 'manual'): Promise<void> {
  const running = cleanups.get(runId);
  if (running) return running;
  const run = runs.getRun(runId);
  if (!run) return Promise.reject(new Error('Run not found'));
  if (run.cleanedAt) return Promise.resolve();
  if (activeRuns.has(runId) || !ENDED.has(run.status)) return Promise.reject(new Error('Only a run that has ended can be cleaned up. Cancel it first.'));

  const cleanup = (async () => {
    try {
      const removed = await removeRunFiles(run);
      runs.markCleaned(run.id);
      runs.addEvent(run.id, null, 'workspace_cleaned', { reason, removed });
    } catch (error) {
      runs.addEvent(run.id, null, 'workspace_cleanup_failed', { reason, error: errorMessage(error) });
      throw error;
    } finally {
      cleanups.delete(runId);
    }
  })();
  cleanups.set(runId, cleanup);
  return cleanup;
}

/** Cleans up every ended run whose files are still there, optionally only those of one workflow. Returns how many were cleaned. */
export async function cleanUpEndedRuns(workflowId?: string): Promise<number> {
  let cleaned = 0;
  for (const run of runs.listUncleanedFinishedRuns(workflowId)) {
    if (activeRuns.has(run.id)) continue;
    try {
      await cleanUpRun(run.id, 'manual');
      cleaned += 1;
    } catch {
      // Recorded on the run as workspace_cleanup_failed; carry on with the others.
    }
  }
  return cleaned;
}

/** Refuses to continue a run whose files are gone: its blocks would run in an empty folder. */
function assertNotCleaned(run: Run): void {
  if (run.cleanedAt || cleanups.has(run.id)) throw new Error(CLEANED_UP);
}

/**
 * Applies a human decision to a waiting run.
 *  - approved: continue with the next step
 *  - rejected with "On reject, go back to" configured: resume at that step, with the comment as feedback for Claude
 *  - rejected otherwise: the run ends as cancelled
 */
export function resolveApproval(approvalId: string, decision: 'approved' | 'rejected', comment: string, answer: ApprovalAnswer = {}): void {
  const approval = runs.getApproval(approvalId);
  if (!approval || approval.status !== 'pending') throw new Error('This approval is no longer pending');
  const run = runs.getRun(approval.runId);
  if (!run || run.status !== 'waiting') throw new Error('The run is not waiting for approval');

  const step = run.definition.steps[run.stepIndex];
  if (approval.kind === 'before_step') return releaseStep(run, step, approval, decision, comment, answer);
  runs.resolveApproval(approvalId, decision, comment);
  run.context.steps[step.id] = { output: { decision, comment } };
  markEnded(run, step.id);
  runs.addEvent(run.id, step.id, 'approval_resolved', { approvalId, decision, comment });

  if (decision === 'approved') {
    run.stepIndex += 1;
  } else {
    const goBackTo = run.definition.steps.findIndex((candidate) => candidate.id === step.with.onReject);
    if (goBackTo === -1) return finish(run, 'cancelled', `Rejected${comment ? `: ${comment}` : ''}`);
    run.stepIndex = goBackTo;
    run.context.feedback = comment || 'The reviewer rejected the result without a comment.';
  }
  runs.saveRun(run);
  void executeRun(run.id);
}

/** What a person can hand over with their answer, besides the comment. */
export interface ApprovalAnswer {
  /** For a pause before a "Run Claude" block: the prompt to send instead of the one shown. */
  prompt?: string;
}

/**
 * Answers a pause before a block.
 *  - approved: the block runs now, with the edited prompt if one was given (used for this start only)
 *  - rejected: the run ends as cancelled
 */
function releaseStep(run: Run, step: StepConfig, approval: Approval, decision: 'approved' | 'rejected', comment: string, answer: ApprovalAnswer): void {
  const edited = decision === 'approved' && answer.prompt !== undefined && answer.prompt !== approval.data.prompt;
  if (edited && !answer.prompt!.trim()) throw new Error('The prompt cannot be empty');
  runs.resolveApproval(approval.id, decision, comment);
  runs.addEvent(run.id, step.id, 'approval_resolved', { approvalId: approval.id, kind: approval.kind, decision, comment });
  if (decision === 'rejected') return finish(run, 'cancelled', `Stopped before "${step.name ?? step.id}"${comment ? `: ${comment}` : ''}`);

  run.context.released = step.id;
  if (edited) {
    run.context.promptOnce = { ...run.context.promptOnce, [step.id]: answer.prompt! };
    runs.addEvent(run.id, step.id, 'prompt_edited', { when: 'before run' });
  }
  runs.saveRun(run);
  void executeRun(run.id);
}

/**
 * Sets (or with `null` clears) the prompt a "Run agent" block of this run uses
 * instead of the workflow's, every time it starts from now on. It is a template,
 * like the workflow's prompt. A block that is running right now keeps the
 * prompt it started with; the change applies to its next start.
 */
export function setPromptOverride(runId: string, stepId: string, prompt: string | null): Run {
  // A run that is executing is changed in the engine's own copy, which it saves after each block.
  const run = activeRuns.get(runId)?.run ?? runs.getRun(runId);
  if (!run) throw new Error('Run not found');
  if (run.status === 'succeeded') throw new Error('This run has finished');
  assertNotCleaned(run);
  const step = run.definition.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error(`This run has no block "${stepId}"`);
  if (!isAgentStep(step.type)) throw new Error('Only "Run agent" blocks have a prompt');

  const overrides = { ...run.context.promptOverrides };
  if (prompt === null) {
    delete overrides[stepId];
  } else {
    if (!prompt.trim()) throw new Error('The prompt cannot be empty');
    overrides[stepId] = prompt;
  }
  run.context.promptOverrides = overrides;
  runs.saveRun(run);
  runs.addEvent(run.id, stepId, prompt === null ? 'prompt_override_cleared' : 'prompt_override_set', {});
  return run;
}

/**
 * Changes how a condition of this run is decided, or with `null` goes back to
 * the workflow's (see docs/CONDITION_OVERRIDES.md). For a condition block it
 * replaces the expression or picks the branch; for any other block it replaces
 * its `if`, or runs or skips the block. A block that is being checked or run
 * right now keeps its decision; the change applies the next time the run
 * reaches it.
 */
export function setConditionOverride(runId: string, stepId: string, input: unknown): Run {
  // A run that is executing is changed in the engine's own copy, which it saves after each block.
  const run = activeRuns.get(runId)?.run ?? runs.getRun(runId);
  if (!run) throw new Error('Run not found');
  if (run.status === 'succeeded') throw new Error('This run has finished');
  assertNotCleaned(run);
  const step = run.definition.steps.find((candidate) => candidate.id === stepId);
  if (!step) throw new Error(`This run has no block "${stepId}"`);
  if (!hasCondition(step)) throw new Error('Only condition blocks and blocks with "Run only if" have a condition to change');

  const overrides = { ...run.context.conditionOverrides };
  if (input === null) {
    delete overrides[stepId];
  } else {
    overrides[stepId] = validateOverride(input);
  }
  run.context.conditionOverrides = overrides;
  runs.saveRun(run);
  runs.addEvent(run.id, stepId, input === null ? 'condition_override_cleared' : 'condition_override_set', input === null ? {} : { ...overrides[stepId] });
  return run;
}

export function cancelRun(runId: string): void {
  const active = activeRuns.get(runId);
  if (active) return active.controller.abort();

  const run = runs.getRun(runId);
  if (!run || !['queued', 'waiting'].includes(run.status)) return;
  runs.dismissPendingApprovals(runId);
  finish(run, 'cancelled', 'Cancelled');
}

/**
 * Continues a failed or cancelled run from the step it stopped at.
 *
 * A retry is a person saying "try again", so the going-back counters of the
 * condition blocks start from zero. Without that, a run that failed because a
 * condition used up its `maxRepeats` would fail again right away: the
 * condition is still false and it would have no repeats left.
 */
export function retryRun(runId: string): void {
  const run = runs.getRun(runId);
  if (!run || !['failed', 'cancelled'].includes(run.status)) throw new Error('Only failed or cancelled runs can be retried');
  assertNotCleaned(run);
  runs.dismissPendingApprovals(runId);
  run.context.repeats = {};
  runs.saveRun(run);
  runs.addEvent(run.id, null, 'retried', { fromStep: run.definition.steps[run.stepIndex]?.id });
  void executeRun(runId);
}

/**
 * Passes over the step a run is at and continues with the next one. For a
 * step that is stuck, or that a person decides the run can do without.
 *  - running: the step's command or Claude session is stopped first
 *  - waiting: the approval is dismissed
 *  - failed or cancelled: like a retry, but starting after the step
 * The step is recorded like one skipped by a condition (`output: null`,
 * `skipped: true`), so later blocks can check `steps.<id>.skipped`.
 */
export function skipStep(runId: string): void {
  const run = runs.getRun(runId);
  if (!run || !['running', 'waiting', 'failed', 'cancelled'].includes(run.status)) throw new Error('Only a run that is running, waiting, failed or cancelled can skip a block');
  if (!run.definition.steps[run.stepIndex]) throw new Error('This run has no block left to skip');
  assertNotCleaned(run);

  const active = activeRuns.get(runId);
  if (active) {
    // executeRun notices the flag when the stopped step throws, and continues from there.
    active.skipRequested = true;
    return active.controller.abort();
  }
  runs.dismissPendingApprovals(runId);
  run.context.repeats = {};
  skipCurrentStep(run);
  void executeRun(runId);
}

/** Statuses from which a person can move a run to another block. */
const CAN_CONTINUE_FROM = new Set<Run['status']>(['running', 'waiting', 'failed', 'cancelled', 'succeeded']);

/**
 * Continues a run from a block a person picks (see docs/CONTINUE_FROM.md).
 *  - a block further down: the blocks in between are passed over, recorded as skipped by hand
 *  - the block the run is at, or one further up: that block and the ones after it run again;
 *    their earlier outputs stay readable until each one runs again
 *  - running: what runs now is stopped first
 *  - waiting: the approval is dismissed
 *  - failed, cancelled, succeeded: the run starts again at the block
 * Like a retry, the going-back counters of the condition blocks start from zero. A block with
 * "Pause before" runs right away: picking it is the person's go-ahead.
 */
export function continueFrom(runId: string, stepId: string): void {
  const run = runs.getRun(runId);
  if (!run || !CAN_CONTINUE_FROM.has(run.status)) throw new Error('Only a run that is running, waiting, failed, cancelled or succeeded can continue from a block');
  if (!run.definition.steps.some((step) => step.id === stepId)) throw new Error(`This run has no block "${stepId}"`);
  assertNotCleaned(run);

  const active = activeRuns.get(runId);
  if (active) {
    // executeRun notices the request when the stopped step throws, and continues from the block.
    active.continueFromRequested = stepId;
    return active.controller.abort();
  }
  runs.dismissPendingApprovals(runId);
  moveTo(run, stepId);
  void executeRun(runId);
}

/** Moves a stopped run to the block `stepId`, for `continueFrom`. Saves the run. */
function moveTo(run: Run, stepId: string): void {
  const steps = run.definition.steps;
  const from = run.stepIndex;
  const to = steps.findIndex((step) => step.id === stepId);
  // A run that ended successfully is past its last block, so there is nothing to pass over.
  const passedOver = run.status === 'succeeded' ? [] : steps.slice(from, to);
  // The block the run stopped at ends here, whether it is passed over or runs again.
  markEnded(run, steps[from]?.id);
  for (const step of passedOver) skip(run, step, `${SKIPPED_BY_HAND}: the run continued from "${steps[to].name ?? stepId}"`);
  run.stepIndex = to;
  run.context.repeats = {};
  run.context.released = stepId;
  runs.addEvent(run.id, null, 'continued_from', { stepId, fromStep: steps[from]?.id ?? null, passedOver: passedOver.map((step) => step.id) });
  runs.saveRun(run);
}

/** Marks the step at `run.stepIndex` as skipped by a person and moves the run to the next step. */
function skipCurrentStep(run: Run): void {
  skip(run, run.definition.steps[run.stepIndex], SKIPPED_BY_HAND);
  run.stepIndex += 1;
  runs.saveRun(run);
}

/**
 * Switches a run to another definition of its workflow, usually the latest one
 * after it was edited. Finished blocks keep their results; the block the run
 * is at and the blocks after it come from `definition` (see apply-definition.ts).
 *  - running: the step that runs now finishes as it is, the switch happens right after it
 *  - waiting, failed, cancelled: the switch happens now; a failed run then continues on Retry
 *  - waiting at a block that `definition` removed: its approval is dismissed and the run continues
 * `version` is the workflow version the definition comes from; the run records it as `workflowVersion`.
 * Returns the plan, and whether the switch still has to wait for the running step.
 */
export function applyDefinition(runId: string, definition: WorkflowDefinition, version?: number): { plan: ApplyPlan; deferred: boolean } {
  const run = runs.getRun(runId);
  if (!run) throw new Error('Run not found');
  if (run.status === 'succeeded') throw new Error('This run has finished. Start a new run to use the latest workflow.');
  assertNotCleaned(run);

  const plan = planApply(run.definition, definition, run.stepIndex);
  if (plan.upToDate) return { plan, deferred: false };

  const active = activeRuns.get(runId);
  if (active) {
    active.pendingDefinition = definition;
    active.pendingVersion = version;
    runs.addEvent(run.id, null, 'definition_queued', { reason: 'The workflow changes apply once the current block is done.' });
    return { plan, deferred: true };
  }
  applyToStoppedRun(run, definition, version);
  return { plan, deferred: false };
}

/** Switches a run that is not executing. A run waiting at a removed block has nothing left to wait for, so it continues. */
function applyToStoppedRun(run: Run, definition: WorkflowDefinition, version: number | undefined): void {
  const plan = switchDefinition(run, definition, version);
  runs.saveRun(run);
  if (run.status === 'waiting' && plan.currentRemoved) {
    runs.dismissPendingApprovals(run.id);
    void executeRun(run.id);
  }
}

/** Replaces the run's definition in memory and moves its position to the matching block. The caller saves the run. */
function switchDefinition(run: Run, definition: WorkflowDefinition, version: number | undefined): ApplyPlan {
  const plan = planApply(run.definition, definition, run.stepIndex);
  // The one place, besides runs.createRun, where a run's definition (and so its workflow version) is set.
  const fromVersion = run.workflowVersion;
  run.definition = definition;
  run.workflowVersion = version;
  run.stepIndex = plan.continueIndex;
  runs.addEvent(run.id, null, 'definition_applied', { blocks: plan.blocks, sections: plan.sections, continueAt: plan.continueAt, fromVersion, toVersion: version });
  return plan;
}

/** Runs that can still use a value: everything but a run that has finished successfully. */
const ACCEPTS_VALUES = new Set<Run['status']>(['queued', 'running', 'waiting', 'failed', 'cancelled']);

/**
 * The run to change from outside the loop: the loop's own object while the
 * run executes, so the change is not overwritten by its next save, otherwise
 * the stored run.
 */
function runToChange(runId: string): Run {
  const run = activeRuns.get(runId)?.run ?? runs.getRun(runId);
  if (!run) throw new Error('Run not found');
  if (!ACCEPTS_VALUES.has(run.status)) throw new Error('This run has finished. Values can only be added to a run that is still open.');
  if (run.cleanedAt) throw new Error('The files of this run were cleaned up, so it cannot continue. Start a new run instead.');
  return run;
}

/**
 * Adds a value to an open run, or replaces it. Blocks that start after this
 * read it as `vars.<name>`. A block that is running right now does not see it:
 * its settings were filled in when it started.
 */
export function setRunValue(runId: string, name: string, value: unknown): Record<string, unknown> {
  const run = runToChange(runId);
  const vars = withValue(run.context.vars, name, value);
  const replaced = listValues(run.context.vars).some(([existing]) => existing === name);
  run.context.vars = vars;
  runs.saveRun(run);
  runs.addEvent(run.id, null, 'value_set', { name, value, replaced, atStep: run.definition.steps[run.stepIndex]?.id ?? null });
  return vars;
}

/** Removes a value a person added. Blocks that start after this read it as empty. */
export function removeRunValue(runId: string, name: string): Record<string, unknown> {
  const run = runToChange(runId);
  const { vars, removed } = withoutValue(run.context.vars, name);
  if (!removed) throw new Error(`This run has no value named "${name}"`);
  run.context.vars = vars;
  runs.saveRun(run);
  runs.addEvent(run.id, null, 'value_removed', { name });
  return vars;
}

/** Called once at startup: runs that were executing when the server stopped cannot continue on their own. */
export function recoverInterruptedRuns(): void {
  for (const status of ['running', 'queued'] as const) {
    for (const run of runs.listRunsByStatus(status)) {
      finish(run, 'failed', 'Interrupted by a restart. Retry to continue from this step.');
    }
  }
}

/** Resolves when no run is executing and no cleanup is deleting files. Used by tests. */
export async function waitForIdle(): Promise<void> {
  // A finished run schedules its cleanup for later; wait for scheduled ones too, or a test can look before it started.
  do await new Promise((resolve) => setTimeout(resolve, 20));
  while (activeRuns.size > 0 || scheduledCleanups.size > 0 || cleanups.size > 0);
}
