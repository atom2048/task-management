// Task data service: row mapping, CRUD with undo logging, tag/reminder
// attachment, recurrence spawning, and the undo engine.
//
// Every mutation path (REST, sync, chat) goes through here so undo,
// soft delete and idempotent semantics stay identical everywhere.

import { localToUtcIso, utcIsoToLocal } from "../shared/datetime";
import {
  nextOccurrence,
  parseRecurrence,
  serializeRecurrence,
  type RecurrenceRule,
} from "../shared/recurrence";
import type { Category, Priority, Tag, Task } from "../shared/types";
import { newId, nowIso } from "./util";

export interface TaskRow {
  id: string;
  user_id: string;
  title: string;
  notes: string | null;
  due_at: string | null;
  due_has_time: number;
  priority: string;
  category: string;
  done: number;
  source: string;
  parent_id: string | null;
  recurrence: string | null;
  series_id: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TagRow {
  id: string;
  user_id: string;
  name: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export function rowToTag(r: TagRow): Tag {
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    deletedAt: r.deleted_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Normalized write model used by REST, sync and chat. */
export interface TaskInput {
  title: string;
  notes: string | null;
  dueAt: string | null;
  dueHasTime: boolean;
  priority: Priority;
  category: Category;
  done: boolean;
  parentId: string | null;
  recurrence: RecurrenceRule | null;
  seriesId: string | null;
  tagIds: string[];
  remindAt: string | null;
}

export function rowToTask(r: TaskRow, tagIds: string[], remindAt: string | null): Task {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    notes: r.notes,
    dueAt: r.due_at,
    dueHasTime: r.due_has_time === 1,
    priority: r.priority as Priority,
    category: r.category as Category,
    done: r.done === 1,
    source: r.source as Task["source"],
    parentId: r.parent_id,
    recurrence: parseRecurrence(r.recurrence),
    seriesId: r.series_id,
    deletedAt: r.deleted_at,
    remindAt,
    tagIds,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function snapshotOf(r: TaskRow, tagIds: string[], remindAt: string | null): TaskInput & { deletedAt: string | null } {
  return {
    title: r.title,
    notes: r.notes,
    dueAt: r.due_at,
    dueHasTime: r.due_has_time === 1,
    priority: r.priority as Priority,
    category: r.category as Category,
    done: r.done === 1,
    parentId: r.parent_id,
    recurrence: parseRecurrence(r.recurrence),
    seriesId: r.series_id,
    tagIds,
    remindAt,
    deletedAt: r.deleted_at,
  };
}

// ------------------------------------------------------------------ reading

export async function getTaskRow(
  db: D1Database,
  userId: string,
  id: string,
): Promise<TaskRow | null> {
  const row = await db
    .prepare("SELECT * FROM tasks WHERE id = ?1 AND user_id = ?2")
    .bind(id, userId)
    .first<TaskRow>();
  return row ?? null;
}

async function metaFor(
  db: D1Database,
  userId: string,
  taskIds: string[],
): Promise<Map<string, { tagIds: string[]; remindAt: string | null }>> {
  const out = new Map<string, { tagIds: string[]; remindAt: string | null }>();
  if (taskIds.length === 0) return out;
  for (const id of taskIds) out.set(id, { tagIds: [], remindAt: null });
  const ph = taskIds.map(() => "?").join(",");
  const { results: tagRows } = await db
    .prepare(`SELECT task_id, tag_id FROM task_tags WHERE task_id IN (${ph})`)
    .bind(...taskIds)
    .all<{ task_id: string; tag_id: string }>();
  for (const r of tagRows) out.get(r.task_id)?.tagIds.push(r.tag_id);
  const { results: remRows } = await db
    .prepare(
      `SELECT task_id, MIN(remind_at) AS ra FROM reminders
       WHERE user_id = ?1 AND sent_at IS NULL AND task_id IN (${ph}) GROUP BY task_id`,
    )
    .bind(userId, ...taskIds)
    .all<{ task_id: string; ra: string }>();
  for (const r of remRows) {
    const m = out.get(r.task_id);
    if (m) m.remindAt = r.ra;
  }
  return out;
}

export async function toFullTask(db: D1Database, row: TaskRow): Promise<Task> {
  const meta = await metaFor(db, row.user_id, [row.id]);
  const m = meta.get(row.id);
  return rowToTask(row, m?.tagIds ?? [], m?.remindAt ?? null);
}

export async function listTasks(
  db: D1Database,
  userId: string,
  opts: { since?: string; includeDeleted?: boolean } = {},
): Promise<Task[]> {
  let sql = "SELECT * FROM tasks WHERE user_id = ?1";
  const binds: unknown[] = [userId];
  if (!opts.includeDeleted) sql += " AND deleted_at IS NULL";
  if (opts.since) {
    sql += " AND updated_at > ?2";
    binds.push(opts.since);
  }
  sql += " ORDER BY updated_at ASC LIMIT 2000";
  const { results } = await db.prepare(sql).bind(...binds).all<TaskRow>();
  const meta = await metaFor(db, userId, results.map((r) => r.id));
  return results.map((r) => {
    const m = meta.get(r.id);
    return rowToTask(r, m?.tagIds ?? [], m?.remindAt ?? null);
  });
}

export async function listTags(
  db: D1Database,
  userId: string,
  opts: { since?: string } = {},
): Promise<Tag[]> {
  let sql = "SELECT * FROM tags WHERE user_id = ?1";
  const binds: unknown[] = [userId];
  if (opts.since) {
    sql += " AND updated_at > ?2";
    binds.push(opts.since);
  }
  sql += " ORDER BY name ASC LIMIT 500";
  const { results } = await db.prepare(sql).bind(...binds).all<TagRow>();
  return results.map(rowToTag);
}

// ------------------------------------------------------------------ writing

export interface LogOpts {
  /** Record an undo entry. */
  log?: boolean;
  groupId?: string;
  /** User timezone, needed when a completion spawns a recurrence. */
  timeZone?: string;
}

async function logAction(
  db: D1Database,
  userId: string,
  groupId: string,
  kind: "create" | "update" | "delete" | "restore",
  taskId: string,
  before: unknown,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO action_log (id, user_id, group_id, kind, task_id, before, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    )
    .bind(newId(), userId, groupId, kind, taskId, before ? JSON.stringify(before) : null, nowIso())
    .run();
}

async function replaceTags(db: D1Database, taskId: string, tagIds: string[]): Promise<void> {
  await db.prepare("DELETE FROM task_tags WHERE task_id = ?1").bind(taskId).run();
  for (const tagId of tagIds.slice(0, 20)) {
    await db
      .prepare("INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?1, ?2)")
      .bind(taskId, tagId)
      .run();
  }
}

async function replaceReminder(
  db: D1Database,
  userId: string,
  taskId: string,
  remindAt: string | null,
): Promise<void> {
  await db
    .prepare("DELETE FROM reminders WHERE task_id = ?1 AND sent_at IS NULL")
    .bind(taskId)
    .run();
  if (remindAt) {
    await db
      .prepare(
        "INSERT INTO reminders (id, task_id, user_id, remind_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
      )
      .bind(newId(), taskId, userId, remindAt, nowIso())
      .run();
  }
}

export async function insertTask(
  db: D1Database,
  userId: string,
  input: TaskInput,
  source: "chat" | "manual",
  opts: LogOpts & { id?: string; createdAt?: string; updatedAt?: string } = {},
): Promise<Task> {
  const id = opts.id ?? newId();
  const ts = opts.updatedAt ?? nowIso();
  const created = opts.createdAt ?? ts;
  const seriesId = input.recurrence ? (input.seriesId ?? id) : input.seriesId;
  await db
    .prepare(
      `INSERT INTO tasks (id, user_id, title, notes, due_at, due_has_time, priority, category,
        done, source, parent_id, recurrence, series_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
    )
    .bind(
      id, userId, input.title, input.notes, input.dueAt, input.dueHasTime ? 1 : 0,
      input.priority, input.category, input.done ? 1 : 0, source, input.parentId,
      serializeRecurrence(input.recurrence), seriesId, created, ts,
    )
    .run();
  await replaceTags(db, id, input.tagIds);
  await replaceReminder(db, userId, id, input.remindAt);
  if (opts.log) {
    await logAction(db, userId, opts.groupId ?? newId(), "create", id, null);
  }
  const row = await getTaskRow(db, userId, id);
  return toFullTask(db, row as TaskRow);
}

/**
 * Spawn the next occurrence of a recurring task that was just completed.
 * The completed instance loses its recurrence (the series continues on
 * the new instance), which makes the operation naturally idempotent:
 * un-completing and re-completing cannot spawn twice because the rule
 * is gone. Undo restores the rule from the logged snapshot.
 * Returns the spawned task id, or null.
 */
async function spawnNextOccurrence(
  db: D1Database,
  userId: string,
  completed: TaskRow,
  timeZone: string,
): Promise<string | null> {
  const rule = parseRecurrence(completed.recurrence);
  if (!rule || !completed.due_at) return null;
  const local = utcIsoToLocal(completed.due_at, timeZone);
  const [datePart, timePart] = local.split("T") as [string, string];
  const [y, mo, d] = datePart.split("-").map(Number) as [number, number, number];
  const next = nextOccurrence(rule, { year: y, month: mo, day: d });
  const pad = (n: number) => String(n).padStart(2, "0");
  const nextLocal = `${next.year}-${pad(next.month)}-${pad(next.day)}T${timePart}`;
  const nextDueAt = localToUtcIso(nextLocal, timeZone);

  const meta = await metaFor(db, userId, [completed.id]);
  const m = meta.get(completed.id);
  let nextRemind: string | null = null;
  if (m?.remindAt && completed.due_at) {
    const delta = new Date(completed.due_at).getTime() - new Date(m.remindAt).getTime();
    nextRemind = new Date(new Date(nextDueAt).getTime() - delta).toISOString();
  }
  const spawned = await insertTask(
    db,
    userId,
    {
      title: completed.title,
      notes: completed.notes,
      dueAt: nextDueAt,
      dueHasTime: completed.due_has_time === 1,
      priority: completed.priority as Priority,
      category: completed.category as Category,
      done: false,
      parentId: completed.parent_id,
      recurrence: rule,
      seriesId: completed.series_id ?? completed.id,
      tagIds: m?.tagIds ?? [],
      remindAt: nextRemind,
    },
    completed.source as "chat" | "manual",
    {},
  );
  await db
    .prepare("UPDATE tasks SET recurrence = NULL WHERE id = ?1")
    .bind(completed.id)
    .run();
  return spawned.id;
}

export interface UpdateResult {
  task: Task;
  spawnedId: string | null;
}

export async function updateTask(
  db: D1Database,
  userId: string,
  id: string,
  patch: Partial<TaskInput> & { deletedAt?: string | null; updatedAt?: string },
  opts: LogOpts = {},
): Promise<UpdateResult | null> {
  const existing = await getTaskRow(db, userId, id);
  if (!existing) return null;
  const meta = await metaFor(db, userId, [id]);
  const m = meta.get(id);
  const before = snapshotOf(existing, m?.tagIds ?? [], m?.remindAt ?? null);

  const next: TaskInput & { deletedAt: string | null } = {
    title: patch.title ?? before.title,
    notes: patch.notes !== undefined ? patch.notes : before.notes,
    dueAt: patch.dueAt !== undefined ? patch.dueAt : before.dueAt,
    dueHasTime: patch.dueHasTime !== undefined ? patch.dueHasTime : before.dueHasTime,
    priority: patch.priority ?? before.priority,
    category: patch.category ?? before.category,
    done: patch.done !== undefined ? patch.done : before.done,
    parentId: patch.parentId !== undefined ? patch.parentId : before.parentId,
    recurrence: patch.recurrence !== undefined ? patch.recurrence : before.recurrence,
    seriesId: patch.seriesId !== undefined ? patch.seriesId : before.seriesId,
    tagIds: patch.tagIds ?? before.tagIds,
    remindAt: patch.remindAt !== undefined ? patch.remindAt : before.remindAt,
    deletedAt: patch.deletedAt !== undefined ? patch.deletedAt : before.deletedAt,
  };
  const ts = patch.updatedAt ?? nowIso();
  await db
    .prepare(
      `UPDATE tasks SET title = ?1, notes = ?2, due_at = ?3, due_has_time = ?4, priority = ?5,
       category = ?6, done = ?7, parent_id = ?8, recurrence = ?9, series_id = ?10,
       deleted_at = ?11, updated_at = ?12 WHERE id = ?13`,
    )
    .bind(
      next.title, next.notes, next.dueAt, next.dueHasTime ? 1 : 0, next.priority,
      next.category, next.done ? 1 : 0, next.parentId, serializeRecurrence(next.recurrence),
      next.seriesId, next.deletedAt, ts, id,
    )
    .run();
  if (patch.tagIds) await replaceTags(db, id, patch.tagIds);
  if (patch.remindAt !== undefined) await replaceReminder(db, userId, id, patch.remindAt);

  let spawnedId: string | null = null;
  const wasDone = existing.done === 1;
  if (!wasDone && next.done && next.recurrence && next.dueAt && !next.deletedAt) {
    const fresh = await getTaskRow(db, userId, id);
    if (fresh) {
      spawnedId = await spawnNextOccurrence(db, userId, fresh, opts.timeZone ?? "UTC");
    }
  }
  if (opts.log) {
    await logAction(db, userId, opts.groupId ?? newId(), "update", id, {
      task: before,
      spawnedId,
    });
  }
  const row = await getTaskRow(db, userId, id);
  return { task: await toFullTask(db, row as TaskRow), spawnedId };
}

export async function softDeleteTask(
  db: D1Database,
  userId: string,
  id: string,
  opts: LogOpts & { updatedAt?: string } = {},
): Promise<boolean> {
  const existing = await getTaskRow(db, userId, id);
  if (!existing || existing.deleted_at) return false;
  if (opts.log) {
    const meta = await metaFor(db, userId, [id]);
    const m = meta.get(id);
    await logAction(
      db, userId, opts.groupId ?? newId(), "delete", id,
      snapshotOf(existing, m?.tagIds ?? [], m?.remindAt ?? null),
    );
  }
  await db
    .prepare("UPDATE tasks SET deleted_at = ?1, updated_at = ?2 WHERE id = ?3")
    .bind(nowIso(), opts.updatedAt ?? nowIso(), id)
    .run();
  return true;
}

// --------------------------------------------------------------------- undo

interface ActionRow {
  id: string;
  group_id: string;
  kind: string;
  task_id: string;
  before: string | null;
}

/**
 * Revert the most recent undoable action group. Returns a summary of
 * what was reverted, or null when there is nothing to undo.
 */
export async function performUndo(
  db: D1Database,
  userId: string,
): Promise<{ kind: string; count: number } | null> {
  const latest = await db
    .prepare(
      `SELECT * FROM action_log WHERE user_id = ?1 AND undone_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(userId)
    .first<ActionRow>();
  if (!latest) return null;
  const { results } = await db
    .prepare(
      `SELECT * FROM action_log WHERE user_id = ?1 AND group_id = ?2 AND undone_at IS NULL
       ORDER BY created_at DESC`,
    )
    .bind(userId, latest.group_id)
    .all<ActionRow>();

  for (const entry of results) {
    if (entry.kind === "create") {
      await db
        .prepare("UPDATE tasks SET deleted_at = ?1, updated_at = ?2 WHERE id = ?3 AND user_id = ?4")
        .bind(nowIso(), nowIso(), entry.task_id, userId)
        .run();
    } else if (entry.kind === "delete" || entry.kind === "restore") {
      await db
        .prepare("UPDATE tasks SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2 AND user_id = ?3")
        .bind(nowIso(), entry.task_id, userId)
        .run();
    } else if (entry.kind === "update" && entry.before) {
      const parsed = JSON.parse(entry.before) as {
        task: TaskInput & { deletedAt: string | null };
        spawnedId?: string | null;
      };
      const b = parsed.task;
      await updateTask(db, userId, entry.task_id, { ...b, deletedAt: b.deletedAt }, {});
      if (parsed.spawnedId) {
        await db
          .prepare("UPDATE tasks SET deleted_at = ?1, updated_at = ?2 WHERE id = ?3 AND user_id = ?4")
          .bind(nowIso(), nowIso(), parsed.spawnedId, userId)
          .run();
      }
    }
    await db
      .prepare("UPDATE action_log SET undone_at = ?1 WHERE id = ?2")
      .bind(nowIso(), entry.id)
      .run();
  }
  return { kind: latest.kind, count: results.length };
}
