// Offline sync protocol.
//
// The client keeps the full task set in IndexedDB and is the UI's
// source of truth. It pushes queued mutations here and pulls changes:
//
//   POST /api/sync  { ops: [...] }   — apply mutations idempotently
//   GET  /api/sync?since=<iso>       — tasks/tags changed since a point
//
// Conflict rule (documented in DESIGN.md): last-write-wins per task by
// the `updatedAt` timestamp the writer stamped; deletes are tombstones
// (deleted_at) that travel through the same channel, so a delete on one
// device wins or loses by the same timestamp rule as any other write.
// Every op carries an idempotency key; the first result is stored and
// replayed verbatim on retries, so re-sending a queue can never create
// duplicates — this is also what makes the login merge exactly-once.

import type { Task } from "../shared/types";
import {
  getTaskRow,
  insertTask,
  listTags,
  listTasks,
  rowToTag,
  softDeleteTask,
  toFullTask,
  updateTask,
  type TagRow,
} from "./tasks";
import { error, json, newId, nowIso, type Env } from "./util";
import { isUuid, sanitizeTaskInput, sanitizeTaskPatch } from "./validate";

interface SyncOp {
  key: string;
  type: string;
  task?: Record<string, unknown>;
  tag?: Record<string, unknown>;
  id?: string;
  updatedAt?: string;
}

interface OpResult {
  key: string;
  status: "applied" | "superseded" | "duplicate" | "rejected";
  task?: Task;
}

async function storedResult(
  env: Env,
  userId: string,
  key: string,
): Promise<OpResult | null> {
  const row = await env.DB.prepare(
    "SELECT response FROM idempotency_keys WHERE user_id = ?1 AND key = ?2",
  )
    .bind(userId, key)
    .first<{ response: string }>();
  if (!row) return null;
  const parsed = JSON.parse(row.response) as OpResult;
  return { ...parsed, status: "duplicate" };
}

async function storeResult(env: Env, userId: string, result: OpResult): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO idempotency_keys (user_id, key, response, created_at)
     VALUES (?1, ?2, ?3, ?4)`,
  )
    .bind(userId, result.key, JSON.stringify(result), nowIso())
    .run();
}

async function applyOp(env: Env, userId: string, op: SyncOp, timeZone: string): Promise<OpResult> {
  const base: OpResult = { key: op.key, status: "applied" };
  if (op.type === "task.upsert") {
    const raw = (op.task ?? {}) as Record<string, unknown>;
    const id = isUuid(raw.id) ? raw.id : null;
    if (!id) return { ...base, status: "rejected" };
    const existing = await getTaskRow(env.DB, userId, id);
    const incomingUpdated = typeof op.updatedAt === "string" ? op.updatedAt : nowIso();
    if (existing) {
      if (existing.updated_at > incomingUpdated) {
        return { ...base, status: "superseded", task: await toFullTask(env.DB, existing) };
      }
      const patch = sanitizeTaskPatch(raw);
      const res = await updateTask(env.DB, userId, id, { ...patch, updatedAt: incomingUpdated }, { timeZone });
      return { ...base, task: res?.task };
    }
    const input = sanitizeTaskInput(raw);
    if (!input) return { ...base, status: "rejected" };
    const task = await insertTask(env.DB, userId, input, "manual", {
      id,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : incomingUpdated,
      updatedAt: incomingUpdated,
    });
    return { ...base, task };
  }
  if (op.type === "task.delete") {
    const id = isUuid(op.id) ? op.id : isUuid(op.task?.id) ? (op.task?.id as string) : null;
    if (!id) return { ...base, status: "rejected" };
    const existing = await getTaskRow(env.DB, userId, id);
    if (!existing) return base;
    const incomingUpdated = typeof op.updatedAt === "string" ? op.updatedAt : nowIso();
    if (existing.updated_at > incomingUpdated && !existing.deleted_at) {
      return { ...base, status: "superseded", task: await toFullTask(env.DB, existing) };
    }
    await softDeleteTask(env.DB, userId, id, { updatedAt: incomingUpdated });
    const row = await getTaskRow(env.DB, userId, id);
    return { ...base, task: row ? await toFullTask(env.DB, row) : undefined };
  }
  if (op.type === "tag.upsert") {
    const raw = (op.tag ?? {}) as Record<string, unknown>;
    const id = isUuid(raw.id) ? raw.id : newId();
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 50) : "";
    if (!name) return { ...base, status: "rejected" };
    const ts = typeof op.updatedAt === "string" ? op.updatedAt : nowIso();
    await env.DB.prepare(
      `INSERT INTO tags (id, user_id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, deleted_at = NULL, updated_at = excluded.updated_at`,
    )
      .bind(id, userId, name, ts)
      .run();
    return base;
  }
  if (op.type === "tag.delete") {
    const id = isUuid(op.id) ? op.id : null;
    if (!id) return { ...base, status: "rejected" };
    const ts = typeof op.updatedAt === "string" ? op.updatedAt : nowIso();
    await env.DB.prepare(
      "UPDATE tags SET deleted_at = ?1, updated_at = ?2 WHERE id = ?3 AND user_id = ?4",
    )
      .bind(ts, ts, id, userId)
      .run();
    return base;
  }
  return { ...base, status: "rejected" };
}

export async function handleSync(req: Request, env: Env, userId: string): Promise<Response> {
  if (req.method === "GET") {
    const url = new URL(req.url);
    const since = url.searchParams.get("since") ?? "";
    const tasks = await listTasks(env.DB, userId, { since, includeDeleted: true });
    const tags = await listTags(env.DB, userId, { since });
    return json({ tasks, tags, serverTime: nowIso() });
  }
  if (req.method !== "POST") return error(405, "method_not_allowed");
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const ops = Array.isArray(body?.ops) ? (body.ops as SyncOp[]) : null;
  if (!ops || ops.length > 200) return error(400, "invalid_ops");
  const timeZone = typeof body?.timezone === "string" ? body.timezone : "UTC";
  const results: OpResult[] = [];
  for (const op of ops) {
    if (!op || typeof op.key !== "string" || !op.key || typeof op.type !== "string") continue;
    const dup = await storedResult(env, userId, op.key);
    if (dup) {
      results.push(dup);
      continue;
    }
    const result = await applyOp(env, userId, op, timeZone);
    await storeResult(env, userId, result);
    results.push(result);
  }
  return json({ results, serverTime: nowIso() });
}
