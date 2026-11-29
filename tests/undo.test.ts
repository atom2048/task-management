import { beforeEach, describe, expect, it } from "vitest";
import {
  getTaskRow,
  insertTask,
  performUndo,
  softDeleteTask,
  updateTask,
  type TaskInput,
} from "../src/worker/tasks";
import { asD1, createFakeD1, seedUser, type FakeD1 } from "./helpers/fake-d1";

const USER = "user-1";
let fake: FakeD1;
let db: D1Database;

const baseInput: TaskInput = {
  title: "Write report",
  notes: null,
  dueAt: "2026-12-01T00:00:00.000Z", // 2026-12-01 09:00 Asia/Tokyo
  dueHasTime: true,
  priority: "high",
  category: "work",
  done: false,
  parentId: null,
  recurrence: null,
  seriesId: null,
  tagIds: [],
  remindAt: null,
};

beforeEach(async () => {
  fake = createFakeD1();
  db = asD1(fake);
  await seedUser(fake, USER);
});

describe("undo", () => {
  it("undoing a create soft-deletes the task", async () => {
    const task = await insertTask(db, USER, baseInput, "manual", { log: true });
    const undone = await performUndo(db, USER);
    expect(undone).toEqual({ kind: "create", count: 1 });
    const row = await getTaskRow(db, USER, task.id);
    expect(row?.deleted_at).not.toBeNull();
    expect(await performUndo(db, USER)).toBeNull();
  });

  it("undoing an update restores the previous fields", async () => {
    const task = await insertTask(db, USER, baseInput, "manual", {});
    await updateTask(db, USER, task.id, { title: "Changed", done: true }, { log: true });
    const undone = await performUndo(db, USER);
    expect(undone?.kind).toBe("update");
    const row = await getTaskRow(db, USER, task.id);
    expect(row?.title).toBe("Write report");
    expect(row?.done).toBe(0);
  });

  it("undoing a delete restores the task", async () => {
    const task = await insertTask(db, USER, baseInput, "manual", {});
    await softDeleteTask(db, USER, task.id, { log: true });
    expect((await getTaskRow(db, USER, task.id))?.deleted_at).not.toBeNull();
    await performUndo(db, USER);
    expect((await getTaskRow(db, USER, task.id))?.deleted_at).toBeNull();
  });

  it("undo reverts a whole bulk group at once", async () => {
    const groupId = "group-1";
    const a = await insertTask(db, USER, baseInput, "chat", { log: true, groupId });
    const b = await insertTask(db, USER, { ...baseInput, title: "Second" }, "chat", { log: true, groupId });
    const undone = await performUndo(db, USER);
    expect(undone?.count).toBe(2);
    expect((await getTaskRow(db, USER, a.id))?.deleted_at).not.toBeNull();
    expect((await getTaskRow(db, USER, b.id))?.deleted_at).not.toBeNull();
  });
});

describe("recurrence spawn", () => {
  it("completing a recurring task spawns the next occurrence exactly once", async () => {
    const task = await insertTask(
      db,
      USER,
      { ...baseInput, recurrence: { freq: "weekly", interval: 1 } },
      "manual",
      {},
    );
    const res = await updateTask(db, USER, task.id, { done: true }, { timeZone: "Asia/Tokyo" });
    expect(res?.spawnedId).toBeTruthy();
    const spawned = await getTaskRow(db, USER, res?.spawnedId as string);
    // 2026-12-01 (Tue) + 7 days, same local time 09:00 JST = 00:00Z.
    expect(spawned?.due_at).toBe("2026-12-08T00:00:00.000Z");
    expect(spawned?.done).toBe(0);
    expect(spawned?.series_id).toBe(task.id);
    // The completed instance lost its rule: re-completing cannot respawn.
    const completed = await getTaskRow(db, USER, task.id);
    expect(completed?.recurrence).toBeNull();
    await updateTask(db, USER, task.id, { done: false }, {});
    const again = await updateTask(db, USER, task.id, { done: true }, { timeZone: "Asia/Tokyo" });
    expect(again?.spawnedId).toBeNull();
  });

  it("undoing a recurring completion removes the spawn and restores the rule", async () => {
    const task = await insertTask(
      db,
      USER,
      { ...baseInput, recurrence: { freq: "daily", interval: 1 } },
      "manual",
      {},
    );
    const res = await updateTask(db, USER, task.id, { done: true }, { log: true, timeZone: "Asia/Tokyo" });
    const spawnedId = res?.spawnedId as string;
    expect(spawnedId).toBeTruthy();
    await performUndo(db, USER);
    const row = await getTaskRow(db, USER, task.id);
    expect(row?.done).toBe(0);
    expect(row?.recurrence).toContain("daily");
    expect((await getTaskRow(db, USER, spawnedId))?.deleted_at).not.toBeNull();
  });
});
