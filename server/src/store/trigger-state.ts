/** What a trigger remembers about external items between polls, e.g. the last known status of a ClickUp task. */
import { db } from '../db.js';

export function readTriggerState<T>(workflowId: string, triggerId: string, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM trigger_state WHERE workflow_id = ? AND trigger_id = ? AND key = ?').get(workflowId, triggerId, key) as { value: string } | undefined;
  return row && (JSON.parse(row.value) as T);
}

export function listTriggerState<T>(workflowId: string, triggerId: string): { key: string; value: T }[] {
  const rows = db.prepare('SELECT key, value FROM trigger_state WHERE workflow_id = ? AND trigger_id = ?').all(workflowId, triggerId) as { key: string; value: string }[];
  return rows.map(({ key, value }) => ({ key, value: JSON.parse(value) as T }));
}

export function writeTriggerState(workflowId: string, triggerId: string, key: string, value: unknown): void {
  db.prepare('INSERT OR REPLACE INTO trigger_state (workflow_id, trigger_id, key, value) VALUES (?, ?, ?, ?)').run(workflowId, triggerId, key, JSON.stringify(value));
}
