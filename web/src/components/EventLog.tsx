/**
 * Renders the event log of a run: what was triggered, what Claude said and did, command output, approvals.
 * Built to stay fast with large logs: entries only re-render when they change, collapsed details are
 * not built until opened, and very long texts are clipped until the person asks for all of them.
 */
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RunEvent } from '../api.ts';
import { agentLabel } from '../agents.ts';
import { clipText, mergeOutput, TEXT_PREVIEW_CHARS } from '../run-log.ts';
import { CodeBlock } from './CodeBlock.tsx';
import { Markdown } from './Markdown.tsx';

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** The first line of a text, short enough for a summary. Does not split the whole text into lines. */
function firstLine(text: string): string {
  const end = text.indexOf('\n');
  return (end === -1 ? text : text.slice(0, end)).slice(0, 120);
}

/** A <details> whose content is only built once opened: big JSON payloads cost nothing while collapsed. */
function Collapsible({ summary, children }: { summary: ReactNode; children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{summary}</summary>
      {open && children()}
    </details>
  );
}

/**
 * Text that may be huge (command output, tool results, payloads). Shows TEXT_PREVIEW_CHARS of it, the end
 * for output, and a button for the rest.
 */
function LongText({ text, keep = 'start', as = 'pre', language }: { text: string; keep?: 'start' | 'end'; as?: 'pre' | 'markdown'; language?: string }) {
  const [full, setFull] = useState(false);
  const { shown, hidden } = full ? { shown: text, hidden: 0 } : clipText(text, TEXT_PREVIEW_CHARS, keep);
  // Output reads like a terminal: keep its box scrolled to the newest line unless the person scrolled up.
  const box = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    if (keep === 'end' && pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [keep, shown]);
  const onScroll = () => {
    const element = box.current;
    if (element) pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  };
  const more = hidden > 0 && (
    <button className="ghost show-all" onClick={() => setFull(true)}>
      {keep === 'end' ? 'Show earlier' : 'Show the rest'} ({Math.ceil(hidden / 1024)} KB more)
    </button>
  );
  const body =
    as === 'pre' ? (
      <CodeBlock ref={box} code={shown} language={hidden > 0 ? undefined : language} onScroll={keep === 'end' ? onScroll : undefined} />
    ) : (
      <Markdown text={shown} />
    );
  return (
    <>
      {keep === 'end' && more}
      {body}
      {keep === 'start' && more}
    </>
  );
}

/** Label and body for each kind of event. Unknown kinds fall back to their raw data. */
function describe(event: RunEvent): { label: string; tone?: string; body: ReactNode } {
  const data = event.data as Record<string, any>;
  switch (event.type) {
    case 'triggered':
      return { label: 'Triggered', body: <Collapsible summary={data.triggerId && data.triggerId !== data.trigger ? `by ${data.triggerId} (${data.trigger})` : `by ${data.trigger}`}>{() => <LongText language="json" text={json(data.payload)} />}</Collapsible> };
    case 'step_started':
      return { label: 'Block started', tone: 'heading', body: data.name };
    case 'step_finished':
      return { label: 'Finished', body: <Collapsible summary="Output">{() => <LongText language="json" text={json(data.output)} />}</Collapsible> };
    case 'step_skipped':
      return { label: 'Block skipped', tone: 'heading', body: `${data.name}: ${data.reason}` };
    case 'condition': {
      // `source` says whether a person changed the condition for this run (see docs/CONDITION_OVERRIDES.md). Older runs do not have it.
      const checked = data.source === 'branch' ? 'Branch picked on the run page' : <><code>{data.expression}</code>{data.source === 'expression' ? ' (set on the run page)' : ''}</>;
      return { label: data.result ? 'Condition true' : 'Condition false', tone: data.result ? 'good' : 'attention', body: <>{checked}{data.goTo ? ` → continues with ${data.goTo === '$end' ? 'the end of the run' : data.goTo}` : ''}</> };
    }
    case 'condition_override_set': {
      const what = data.branch ? (data.branch === 'then' ? 'treated as true' : 'treated as false') : <>checks <code>{data.expression}</code></>;
      return { label: 'Condition changed for this run', body: <>This block's condition is {what}{data.once ? ', the next time only' : ', until you go back to the workflow condition'}.</> };
    }
    case 'condition_override_cleared':
      return { label: 'Condition reset', body: "This block checks the workflow's condition again." };
    case 'agent_prompt':
    case 'claude_prompt':
      // `source` says why the prompt is not the workflow's (see docs/PAUSE_BEFORE.md). Older runs do not have it.
      return { label: data.source && data.source !== 'workflow' ? `Prompt (${data.source})` : 'Prompt', body: <LongText as="markdown" text={String(data.prompt ?? '')} /> };
    case 'prompt_edited':
      return { label: 'Prompt edited before run', body: 'You changed the prompt at the pause. The agent gets your version this time.' };
    case 'prompt_override_set':
      return { label: 'Prompt set for this run', body: 'This block uses the prompt you set on the run page, until you go back to the workflow prompt.' };
    case 'prompt_override_cleared':
      return { label: 'Prompt reset', body: "This block uses the workflow's prompt again." };
    case 'agent_text':
    case 'claude_text':
      return { label: agentLabel(data.agent), tone: 'claude', body: <LongText as="markdown" text={String(data.text ?? '')} /> };
    case 'agent_tool':
    case 'claude_tool':
      return { label: 'Tool call', body: <Collapsible summary={<code>{data.tool}</code>}>{() => <LongText language="json" text={json(data.input)} />}</Collapsible> };
    case 'agent_tool_result':
    case 'claude_tool_result':
      return { label: data.isError ? 'Tool error' : 'Tool result', tone: data.isError ? 'bad' : undefined, body: <Collapsible summary={firstLine(String(data.output))}>{() => <LongText text={String(data.output)} />}</Collapsible> };
    case 'agent_new_session':
    case 'claude_new_session':
      return { label: 'New conversation', body: String(data.reason ?? '') };
    case 'command':
      return { label: 'Command', body: <CodeBlock className="command-line" language="bash" code={String(data.command ?? '')} /> };
    case 'output':
      return { label: 'Output', body: <LongText text={String(data.text ?? '')} keep="end" /> };
    case 'log':
      return { label: 'Info', body: data.message };
    case 'notification':
      return { label: 'Notification', body: `${data.message} (${data.delivered?.length ? `sent to ${data.delivered.join(', ')}` : 'no webhook reached'})` };
    case 'approval_requested':
      return { label: 'Waiting for you', tone: 'attention', body: <Markdown text={String(data.message ?? '')} /> };
    case 'approval_resolved':
      if (data.kind === 'before_step') return { label: data.decision === 'approved' ? 'Released' : 'Stopped', tone: data.decision === 'approved' ? 'good' : 'bad', body: data.decision === 'approved' ? 'You let the block run.' : data.comment || 'You stopped the run before this block.' };
      return { label: data.decision === 'approved' ? 'Approved' : 'Rejected', tone: data.decision === 'approved' ? 'good' : 'bad', body: data.comment || 'No comment' };
    case 'pull_request':
      return { label: 'Pull request', tone: 'good', body: <a href={data.url} target="_blank" rel="noreferrer">{data.url}</a> };
    case 'definition_queued':
      return { label: 'Workflow edits', body: data.reason };
    case 'definition_applied': {
      const blocks = (data.blocks ?? []) as { name: string; kind: string; where: string }[];
      const ahead = blocks.filter((block) => block.where === 'ahead');
      const summary = ahead.length ? ahead.map((block) => `${block.name} (${block.kind})`).join(', ') : 'no blocks ahead changed';
      const versions = typeof data.toVersion === 'number' ? ` (${typeof data.fromVersion === 'number' ? `v${data.fromVersion} → ` : ''}v${data.toVersion})` : '';
      return { label: `Workflow edits applied${versions}`, tone: 'heading', body: `${summary}. Continues with ${data.continueAt ?? 'the end of the run'}.` };
    }
    case 'value_set':
      return { label: data.replaced ? 'Value changed' : 'Value added', body: <><code>{`vars.${data.name}`}</code> = <LongText text={typeof data.value === 'string' ? data.value : json(data.value)} language={typeof data.value === 'string' ? undefined : 'json'} /></> };
    case 'value_removed':
      return { label: 'Value removed', body: <code>{`vars.${data.name}`}</code> };
    case 'continued_from': {
      const passed = (data.passedOver ?? []) as string[];
      return { label: 'Continued from a block', tone: 'heading', body: `from block ${data.stepId}${passed.length ? `, passing over ${passed.join(', ')}` : ''}` };
    }
    case 'retried':
      return { label: 'Retried', body: `from block ${data.fromStep}` };
    case 'workspace_cleaned': {
      const removed = (data.removed ?? []) as string[];
      const who = data.reason === 'automatic' ? 'by the workflow\'s cleanup setting' : 'by hand';
      return { label: 'Files cleaned up', tone: 'heading', body: <Collapsible summary={`${removed.length} folder${removed.length === 1 ? '' : 's'} deleted ${who}`}>{() => <LongText text={removed.join('\n')} />}</Collapsible> };
    }
    case 'workspace_cleanup_failed':
      return { label: 'Cleanup failed', tone: 'bad', body: data.error };
    case 'run_finished':
      return { label: `Run ${data.status}`, tone: data.status === 'succeeded' ? 'good' : 'bad', body: data.error ?? '' };
    default:
      return { label: event.type, body: <LongText text={json(data)} /> };
  }
}

function EventEntry({ event }: { event: RunEvent }) {
  const { label, tone, body } = describe(event);
  return (
    <li className={`event ${tone ? `event-${tone}` : ''}`}>
      <span className="event-meta">
        <time>{new Date(event.createdAt).toLocaleTimeString()}</time>
        <span className="event-label">{label}</span>
      </span>
      <div className="event-body">{body}</div>
    </li>
  );
}

/**
 * Events never change once written, except merged output, which grows at its end. So an entry
 * only needs to re-render when its id or the length of its merged text changes.
 */
const MemoEntry = memo(
  EventEntry,
  (before, after) => before.event.id === after.event.id && String(before.event.data.text ?? '').length === String(after.event.data.text ?? '').length,
);

export function EventLog({ events }: { events: RunEvent[] }) {
  const merged = useMemo(() => mergeOutput(events), [events]);
  return (
    <ol className="event-log">
      {merged.map((event) => (
        <MemoEntry key={event.id} event={event} />
      ))}
    </ol>
  );
}
