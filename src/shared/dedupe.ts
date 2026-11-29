// Duplicate detection for task creation, shared by the server chat
// executor and the client's local (logged-out) mode so both apply the
// exact same rule: among OPEN tasks, a draft whose normalized title
// and due day both match an existing task (or an earlier draft in the
// same batch) is a duplicate and is skipped, never silently doubled.

import type { Task, TaskDraft } from "./types";
import { normalizeText } from "./targets";
import { utcIsoToLocal } from "./datetime";

export function dedupeKey(title: string, dueDay: string): string {
  return `${normalizeText(title)}|${dueDay}`;
}

/** The due day (local YYYY-MM-DD) a task counts under; "" when dateless. */
export function taskDueDay(task: Task, timeZone: string): string {
  return task.dueAt ? utcIsoToLocal(task.dueAt, timeZone).slice(0, 10) : "";
}

export interface DedupePartition {
  fresh: TaskDraft[];
  duplicates: TaskDraft[];
}

/**
 * Split drafts into fresh vs duplicate against the user's open tasks
 * and against each other. `drafts` carry dueLocal (wall time in
 * `timeZone`), whose date part is the due day.
 */
export function partitionDrafts(
  openTasks: Task[],
  drafts: TaskDraft[],
  timeZone: string,
): DedupePartition {
  const seen = new Set(openTasks.map((t) => dedupeKey(t.title, taskDueDay(t, timeZone))));
  const fresh: TaskDraft[] = [];
  const duplicates: TaskDraft[] = [];
  for (const draft of drafts) {
    const key = dedupeKey(draft.title, draft.dueLocal ? draft.dueLocal.slice(0, 10) : "");
    if (seen.has(key)) {
      duplicates.push(draft);
      continue;
    }
    seen.add(key);
    fresh.push(draft);
  }
  return { fresh, duplicates };
}
