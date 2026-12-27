/**
 * ClickUp trigger: starts a run when a task assigned to a user changes, i.e. it
 * moves to another status, gets a tag or gets a comment.
 *
 * It only polls. ClickUp does not say what changed, so the trigger remembers how
 * each task looked the last time (see store/trigger-state.ts) and compares. Every
 * change starts its own run, described by `{{trigger.event...}}`.
 */
import { getCurrentUserId, getFirstTeamId, getTask, listAllAssignedTasks, listTaskComments, type ClickupTask } from '../clickup.js';
import { errorMessage } from '../errors.js';
import { requireSecret } from '../store/secrets.js';
import { listTriggerState, readTriggerState, writeTriggerState } from '../store/trigger-state.js';
import { markSeen } from '../store/workflows.js';
import type { TriggerConfig, Workflow } from '../types.js';
import type { Fire, TriggerType } from './types.js';

/** What the trigger remembers about a task. */
interface Snapshot {
  status: string;
  tags: string[];
  updatedAt: string;
  /** Comments up to this time (ms) were already noticed. */
  commentsUntil: number;
  /** When the comments were last looked at (ms). */
  commentsCheckedAt: number;
  /** The task is no longer open and assigned to the user, so it is not in the list ClickUp returns. */
  gone?: boolean;
}

/**
 * Comments cost one request per task, so they are read when ClickUp reports the task as
 * updated. In case a comment does not count as an update, every poll also reads
 * those of the few tasks that were not checked for the longest time.
 */
const COMMENT_CHECKS_PER_POLL = 10;

const names = (value: unknown) =>
  (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map((name) => String(name).trim().toLowerCase())
    .filter(Boolean);

function readSettings(trigger: TriggerConfig) {
  const raw = trigger.with;
  const value = (key: string, fallback: string) => (raw[key] === undefined || raw[key] === '' ? fallback : String(raw[key]));
  return {
    token: () => requireSecret(value('tokenSecret', 'CLICKUP_TOKEN')),
    teamId: value('teamId', ''),
    assigneeId: value('assigneeId', ''),
    pollSeconds: Math.max(15, Number(value('pollSeconds', '60')) || 60),
    onStatus: raw.onStatus !== false,
    onTag: raw.onTag !== false,
    onComment: raw.onComment !== false,
    statuses: names(raw.statuses),
    tags: names(raw.tags),
    ignoreOwnComments: raw.ignoreOwnComments !== false,
    includeExisting: raw.includeExisting === true,
  };
}

const wanted = (filter: string[], name: string) => filter.length === 0 || filter.includes(name.toLowerCase());

/** One polling pass. */
export async function pollUpdates(workflow: Workflow, trigger: TriggerConfig, fire: Fire): Promise<void> {
  const settings = readSettings(trigger);
  const token = settings.token();
  const pollStarted = Date.now();
  const assigneeId = settings.assigneeId || (await getCurrentUserId(token));
  const teamId = settings.teamId || (await getFirstTeamId(token));
  const tasks = await listAllAssignedTasks(token, teamId, assigneeId);

  const send = (task: ClickupTask, event: Record<string, unknown>) => fire({ source: 'clickup', task, event });
  const read = (taskId: string) => readTriggerState<Snapshot>(workflow.id, trigger.id, taskId);
  const write = (taskId: string, snapshot: Snapshot) => writeTriggerState(workflow.id, trigger.id, taskId, snapshot);

  /** Remembers how the task looks now and starts a run for each difference. Saved first, so a change is never reported twice. */
  const compare = (task: ClickupTask, options: { report: boolean; gone?: boolean }) => {
    const before = read(task.id);
    write(task.id, {
      status: task.status,
      tags: task.tags,
      updatedAt: task.updatedAt,
      commentsUntil: before && settings.onComment ? before.commentsUntil : pollStarted,
      commentsCheckedAt: before?.commentsCheckedAt ?? pollStarted,
      ...(options.gone ? { gone: true } : {}),
    });
    if (!options.report) return;
    // A task seen for the first time (it was just assigned) counts as having moved to its status.
    if (settings.onStatus && before?.status !== task.status && wanted(settings.statuses, task.status)) {
      send(task, { type: 'status', status: task.status, previousStatus: before?.status ?? null });
    }
    if (settings.onTag && before) {
      for (const tag of task.tags) if (!before.tags.includes(tag) && wanted(settings.tags, tag)) send(task, { type: 'tag', tag });
    }
  };

  const firstPoll = markSeen(workflow.id, `updates-baseline:${trigger.id}`);
  const known = new Map(listTriggerState<Snapshot>(workflow.id, trigger.id).map(({ key, value }) => [key, value]));
  for (const task of tasks) compare(task, { report: !firstPoll || settings.includeExisting });

  // Closed and unassigned tasks drop out of the list. Look at each of them once more: closing is a status change too.
  const listed = new Set(tasks.map((task) => task.id));
  for (const [taskId, snapshot] of known) {
    if (listed.has(taskId) || snapshot.gone) continue;
    try {
      const task = await getTask(token, taskId);
      compare(task, { report: task.assignees.some((assignee) => String(assignee.id) === assigneeId), gone: true });
    } catch (error) {
      // Deleted, or no longer visible to the token. Anything else is tried again by the next poll.
      if (!/failed \((401|403|404)\)/.test(errorMessage(error))) throw error;
      write(taskId, { ...snapshot, gone: true });
    }
  }

  if (!settings.onComment) return;
  const ownId = settings.ignoreOwnComments ? await getCurrentUserId(token) : undefined;
  const checkedAt = (task: ClickupTask) => known.get(task.id)?.commentsCheckedAt ?? pollStarted;
  const seenBefore = tasks.filter((task) => known.has(task.id));
  const updated = seenBefore.filter((task) => known.get(task.id)!.updatedAt !== task.updatedAt);
  const waitingLongest = seenBefore
    .filter((task) => !updated.includes(task))
    .sort((a, b) => checkedAt(a) - checkedAt(b))
    .slice(0, COMMENT_CHECKS_PER_POLL);
  for (const task of [...updated, ...waitingLongest]) {
    let comments;
    try {
      comments = await listTaskComments(token, task.id);
    } catch (error) {
      // Forget the update time, so the next poll reads the comments again.
      const snapshot = read(task.id);
      if (snapshot) write(task.id, { ...snapshot, updatedAt: '' });
      console.warn(`ClickUp comments of task ${task.id} could not be read: ${errorMessage(error)}`);
      continue;
    }
    const snapshot = read(task.id);
    if (!snapshot) continue;
    const fresh = comments.filter((comment) => Date.parse(comment.date) > snapshot.commentsUntil);
    write(task.id, { ...snapshot, commentsCheckedAt: Date.now(), commentsUntil: Math.max(snapshot.commentsUntil, ...fresh.map((comment) => Date.parse(comment.date))) });
    for (const { authorId, ...comment } of fresh) if (authorId !== ownId) send(task, { type: 'comment', comment });
  }
}

export const clickupUpdatedTrigger: TriggerType = {
  type: 'clickup_updated',
  title: 'ClickUp task updated',
  description:
    'Starts a run when a task assigned to you changes status, gets a tag or gets a comment. The task is available as {{trigger.task...}} and the change as {{trigger.event.type}} (status, tag or comment), with .status and .previousStatus, .tag, or .comment.text and .comment.author.',
  fields: [
    { key: 'onStatus', label: 'When the status changes', type: 'boolean', default: true },
    { key: 'statuses', label: 'Only to these statuses', type: 'text', placeholder: 'Any status', help: 'Separated by commas, e.g. "waiting production, in review". Upper and lower case do not matter.' },
    { key: 'onTag', label: 'When a tag is added', type: 'boolean', default: true },
    { key: 'tags', label: 'Only these tags', type: 'text', placeholder: 'Any tag', help: 'Separated by commas.' },
    { key: 'onComment', label: 'When someone comments', type: 'boolean', default: true, help: 'Replies inside a comment thread are not noticed.' },
    { key: 'ignoreOwnComments', label: 'Ignore comments of the token owner', type: 'boolean', default: true, help: 'Keeps a workflow that comments on the task from starting itself again.' },
    { key: 'tokenSecret', label: 'ClickUp token secret', type: 'secret', default: 'CLICKUP_TOKEN' },
    { key: 'assigneeId', label: 'Assignee user id', type: 'text', placeholder: 'The owner of the token' },
    { key: 'teamId', label: 'Workspace (team) id', type: 'text', placeholder: 'First workspace of the token' },
    { key: 'pollSeconds', label: 'Poll interval in seconds', type: 'number', default: 60 },
    {
      key: 'includeExisting',
      label: 'Also run for tasks that already have the status',
      type: 'boolean',
      default: false,
      help: 'On the first poll, start a run for every assigned task that is in one of the statuses above.',
    },
  ],

  start(workflow, trigger, fire) {
    const { pollSeconds } = readSettings(trigger);
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const tick = async () => {
      try {
        await pollUpdates(workflow, trigger, fire);
      } catch (error) {
        console.warn(`ClickUp poll for "${workflow.name}" (trigger "${trigger.id}") failed: ${errorMessage(error)}`);
      }
      if (!stopped) timer = setTimeout(tick, pollSeconds * 1000);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  },
};
