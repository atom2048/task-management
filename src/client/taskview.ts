// Task-list assembly: which tasks appear, and how subtasks nest.
//
// One predicate decides membership for parents and subtasks alike
// (F7): a subtask is rendered only under its parent, and only when
// it passes the same search / tag / status filters as a top-level
// task. Before this was unified, children were appended unfiltered,
// so an untagged subtask leaked into a tag-filtered list. A parent
// stays visible when at least one of its children matches, so a
// matching subtask is always reachable — under its parent, never
// floating at the top level.

import type { Task } from "../shared/types";

export type TaskFilter = "all" | "today" | "upcoming" | "overdue" | "done";

export interface ViewCriteria {
  filter: TaskFilter;
  tagFilter: string | null;
  searchQuery: string;
  todayLocal: string;
  nowIso: string;
  localDateOf: (iso: string) => string;
}

export interface TaskGroup {
  task: Task;
  children: Task[];
}

export function matchesView(task: Task, c: ViewCriteria): boolean {
  if (c.searchQuery) {
    const q = c.searchQuery.toLowerCase();
    const hay = `${task.title} ${task.notes ?? ""} ${task.category}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (c.tagFilter && !task.tagIds.includes(c.tagFilter)) return false;
  switch (c.filter) {
    case "today":
      return !task.done && task.dueAt !== null && c.localDateOf(task.dueAt) === c.todayLocal;
    case "upcoming":
      return !task.done && task.dueAt !== null && c.localDateOf(task.dueAt) > c.todayLocal;
    case "overdue":
      return !task.done && task.dueAt !== null && task.dueAt < c.nowIso;
    case "done":
      return task.done;
    default:
      return true;
  }
}

export function assembleVisible(tasks: Task[], c: ViewCriteria): TaskGroup[] {
  const groups: TaskGroup[] = [];
  for (const parent of tasks) {
    if (parent.parentId) continue;
    const children = tasks.filter(
      (t) => t.parentId === parent.id && matchesView(t, c),
    );
    if (matchesView(parent, c) || children.length > 0) {
      groups.push({ task: parent, children });
    }
  }
  return groups;
}
