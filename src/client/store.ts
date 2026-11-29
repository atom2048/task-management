// Local-first data store: IndexedDB is the UI's source of truth.
//
// The app is fully usable logged out and offline: tasks live in
// IndexedDB under the pseudo-user "local". When signed in, a sync
// engine pushes queued mutations to /api/sync (each with an
// idempotency key, so retries and the login merge are exactly-once)
// and pulls server changes since the last sync point. Conflicts use
// the server's documented rule: last-write-wins by updatedAt, with
// tombstones for deletes. AI calls never block persistence — chat
// results are merged into the store like any other change.

import type { Tag, Task } from "../shared/types";

export const LOCAL_USER = "local";

interface SyncOp {
  key: string;
  /** Monotonic queue order (ops must replay in creation order). */
  seq: number;
  type: "task.upsert" | "task.delete" | "tag.upsert" | "tag.delete";
  task?: Task;
  tag?: Tag;
  id?: string;
  updatedAt: string;
}

interface OpResult {
  key: string;
  status: string;
  task?: Task;
}

// ------------------------------------------------------------- IndexedDB

const DB_NAME = "tm-db";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("tasks")) db.createObjectStore("tasks", { keyPath: "id" });
      if (!db.objectStoreNames.contains("tags")) db.createObjectStore("tags", { keyPath: "id" });
      if (!db.objectStoreNames.contains("ops")) db.createObjectStore("ops", { keyPath: "key" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbPromise) dbPromise = openDb();
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const t = d.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

const idb = {
  getAll: <T>(store: string) => tx<T[]>(store, "readonly", (s) => s.getAll() as IDBRequest<T[]>),
  get: <T>(store: string, key: string) => tx<T | undefined>(store, "readonly", (s) => s.get(key) as IDBRequest<T | undefined>),
  put: (store: string, value: unknown) => tx(store, "readwrite", (s) => s.put(value)),
  del: (store: string, key: string) => tx(store, "readwrite", (s) => s.delete(key)),
  clear: (store: string) => tx(store, "readwrite", (s) => s.clear()),
};

async function getMeta(key: string): Promise<string | null> {
  const row = await idb.get<{ key: string; value: string }>("meta", key);
  return row?.value ?? null;
}
async function setMeta(key: string, value: string): Promise<void> {
  await idb.put("meta", { key, value });
}

// ------------------------------------------------------------------ state

let signedIn = false;
let syncing = false;
let onChange: (() => void) | null = null;
let onSyncState: ((pending: number) => void) | null = null;

export function configureStore(opts: {
  onChange: () => void;
  onSyncState?: (pending: number) => void;
}): void {
  onChange = opts.onChange;
  onSyncState = opts.onSyncState ?? null;
}

export function setSignedIn(v: boolean): void {
  signedIn = v;
}

export function isSignedIn(): boolean {
  return signedIn;
}

function emit(): void {
  onChange?.();
  void pendingCount().then((n) => onSyncState?.(n));
}

export async function allTasks(): Promise<Task[]> {
  const tasks = await idb.getAll<Task>("tasks");
  return tasks.filter((t) => !t.deletedAt);
}

export async function allTags(): Promise<Tag[]> {
  const tags = await idb.getAll<Tag>("tags");
  return tags.filter((t) => !t.deletedAt).sort((a, b) => a.name.localeCompare(b.name));
}

async function pendingCount(): Promise<number> {
  const ops = await idb.getAll<SyncOp>("ops");
  return ops.length;
}

// -------------------------------------------------------------- mutations

function stamp(): string {
  return new Date().toISOString();
}

let seqCounter = 0;

async function enqueue(op: Omit<SyncOp, "seq">): Promise<void> {
  if (seqCounter === 0) {
    const existing = await idb.getAll<SyncOp>("ops");
    seqCounter = existing.reduce((m, o) => Math.max(m, o.seq ?? 0), 0);
  }
  seqCounter += 1;
  await idb.put("ops", { ...op, seq: seqCounter });
}

async function recordLocal(task: Task): Promise<void> {
  await idb.put("tasks", task);
  emit();
}

export async function createTaskLocal(input: Omit<Task, "id" | "userId" | "createdAt" | "updatedAt" | "deletedAt" | "remindAt"> & { id?: string; remindAt?: string | null }): Promise<Task> {
  const ts = stamp();
  const task: Task = {
    ...input,
    id: input.id ?? crypto.randomUUID(),
    userId: signedIn ? "me" : LOCAL_USER,
    remindAt: input.remindAt ?? null,
    deletedAt: null,
    createdAt: ts,
    updatedAt: ts,
  };
  pushUndo({ kind: "create", task });
  await recordLocal(task);
  await enqueue({ key: crypto.randomUUID(), type: "task.upsert", task, updatedAt: ts });
  void syncNow();
  return task;
}

export async function updateTaskLocal(id: string, patch: Partial<Task>): Promise<Task | null> {
  const existing = await idb.get<Task>("tasks", id);
  if (!existing) return null;
  pushUndo({ kind: "update", task: existing });
  const next: Task = { ...existing, ...patch, id, updatedAt: stamp() };
  await recordLocal(next);
  await enqueue({ key: crypto.randomUUID(), type: "task.upsert", task: next, updatedAt: next.updatedAt });
  void syncNow();
  return next;
}

export async function deleteTaskLocal(id: string): Promise<void> {
  const existing = await idb.get<Task>("tasks", id);
  if (!existing) return;
  pushUndo({ kind: "delete", task: existing });
  const tomb: Task = { ...existing, deletedAt: stamp(), updatedAt: stamp() };
  await recordLocal(tomb);
  await enqueue({ key: crypto.randomUUID(), type: "task.delete", id, updatedAt: tomb.updatedAt });
  void syncNow();
}

export async function createTagLocal(name: string): Promise<Tag> {
  const ts = stamp();
  const tag: Tag = {
    id: crypto.randomUUID(),
    userId: signedIn ? "me" : LOCAL_USER,
    name,
    deletedAt: null,
    createdAt: ts,
    updatedAt: ts,
  };
  await idb.put("tags", tag);
  await enqueue({ key: crypto.randomUUID(), type: "tag.upsert", tag, updatedAt: ts });
  emit();
  void syncNow();
  return tag;
}

export async function deleteTagLocal(id: string): Promise<void> {
  const existing = await idb.get<Tag>("tags", id);
  if (!existing) return;
  await idb.put("tags", { ...existing, deletedAt: stamp(), updatedAt: stamp() });
  await enqueue({ key: crypto.randomUUID(), type: "tag.delete", id, updatedAt: stamp() });
  emit();
  void syncNow();
}

/** Replace local copies with authoritative server records. */
export async function ingestServerTasks(tasks: Task[]): Promise<void> {
  for (const t of tasks) await idb.put("tasks", t);
  emit();
}

// ------------------------------------------------------------------- undo
// Local undo stack (in-memory): covers logged-out use and gives instant
// feedback while signed in (the server also keeps its own action log;
// the /api/undo endpoint is the cross-device source of truth).

interface UndoEntry {
  kind: "create" | "update" | "delete";
  task: Task;
}
const undoStack: UndoEntry[] = [];

function pushUndo(entry: UndoEntry): void {
  undoStack.push(entry);
  if (undoStack.length > 30) undoStack.shift();
}

export function noteCreatedForUndo(task: Task): void {
  pushUndo({ kind: "create", task });
}

export async function undoLocal(): Promise<boolean> {
  const entry = undoStack.pop();
  if (!entry) return false;
  if (entry.kind === "create") {
    const tomb: Task = { ...entry.task, deletedAt: stamp(), updatedAt: stamp() };
    await recordLocal(tomb);
    await enqueue({ key: crypto.randomUUID(), type: "task.delete", id: entry.task.id, updatedAt: tomb.updatedAt });
  } else {
    await recordLocal({ ...entry.task, updatedAt: stamp() });
    await enqueue({
      key: crypto.randomUUID(),
      type: "task.upsert",
      task: { ...entry.task, updatedAt: stamp() },
      updatedAt: stamp(),
    });
  }
  void syncNow();
  return true;
}

// ------------------------------------------------------------------- sync

async function apiJson<T>(method: string, path: string, body?: unknown): Promise<T | null> {
  try {
    const res = await fetch(path, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function syncNow(): Promise<void> {
  if (!signedIn || syncing || !navigator.onLine) return;
  syncing = true;
  try {
    // Push queued ops in creation order.
    const stored = (await idb.getAll<SyncOp>("ops")).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    if (stored.length > 0) {
      const res = await apiJson<{ results: OpResult[]; serverTime: string }>("POST", "/api/sync", {
        ops: stored,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      });
      if (res) {
        for (const r of res.results) {
          const op = stored.find((o) => o.key === r.key);
          if (op) await idb.del("ops", op.key);
          if (r.task) await idb.put("tasks", r.task);
        }
      }
    }
    // Pull everything changed since the last successful sync.
    const since = (await getMeta("lastSyncAt")) ?? "";
    const pull = await apiJson<{ tasks: Task[]; tags: Tag[]; serverTime: string }>(
      "GET",
      `/api/sync?since=${encodeURIComponent(since)}`,
    );
    if (pull) {
      for (const t of pull.tasks) {
        // Don't clobber records that still have pending local ops.
        const pending = (await idb.getAll<SyncOp>("ops")).some(
          (o) => o.task?.id === t.id || o.id === t.id,
        );
        if (!pending) await idb.put("tasks", t);
      }
      for (const tag of pull.tags) await idb.put("tags", tag);
      await setMeta("lastSyncAt", pull.serverTime);
    }
    emit();
  } finally {
    syncing = false;
  }
}

/**
 * First sign-in: merge device-local tasks into the account exactly
 * once. Local tasks keep their ids; each merge op uses the stable
 * idempotency key `merge:<taskId>`, so even if this runs twice (or the
 * network dies mid-merge) the server applies it a single time.
 */
export async function mergeLocalIntoAccount(): Promise<void> {
  const merged = await getMeta("mergedAccount");
  if (merged === "1") {
    void syncNow();
    return;
  }
  const tasks = await idb.getAll<Task>("tasks");
  const tags = await idb.getAll<Tag>("tags");
  for (const t of tasks) {
    if (t.userId === LOCAL_USER) {
      await enqueue({ key: `merge:${t.id}`, type: "task.upsert", task: t, updatedAt: t.updatedAt });
    }
  }
  for (const tag of tags) {
    if (tag.userId === LOCAL_USER) {
      await enqueue({ key: `merge-tag:${tag.id}`, type: "tag.upsert", tag, updatedAt: tag.updatedAt });
    }
  }
  await setMeta("mergedAccount", "1");
  await setMeta("lastSyncAt", ""); // full pull after merge
  await syncNow();
  // Local copies now belong to the account; normalize their owner mark.
  const after = await idb.getAll<Task>("tasks");
  for (const t of after) {
    if (t.userId === LOCAL_USER) await idb.put("tasks", { ...t, userId: "me" });
  }
}

/** Wipe all local data (sign-out with account deletion, or reset). */
export async function clearAllLocal(): Promise<void> {
  await idb.clear("tasks");
  await idb.clear("tags");
  await idb.clear("ops");
  await idb.clear("meta");
  emit();
}

/** Purge tombstones older than 30 days (housekeeping on boot). */
export async function purgeOldTombstones(): Promise<void> {
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  const tasks = await idb.getAll<Task>("tasks");
  for (const t of tasks) {
    if (t.deletedAt && new Date(t.deletedAt).getTime() < cutoff) {
      await idb.del("tasks", t.id);
    }
  }
}
