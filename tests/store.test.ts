// Client store behavior against an in-memory IndexedDB fake:
// F3 (local recurrence spawn), F4 (banner predicate), F5 (chat
// history persistence).
import { beforeAll, describe, expect, it } from "vitest";
import { installFakeIdb } from "./helpers/fake-idb";

installFakeIdb();

const store = await import("../src/client/store");

const BASE = {
  notes: null,
  dueHasTime: true,
  priority: "none" as const,
  category: "other" as const,
  done: false,
  source: "manual" as const,
  parentId: null,
  seriesId: null,
  tagIds: [] as string[],
};

describe("F4: offline banner predicate", () => {
  it("shows when offline regardless of queue state", () => {
    expect(store.bannerVisible(false, false, 0, false)).toBe(true);
    expect(store.bannerVisible(false, true, 3, true)).toBe(true);
  });

  it("never shows for local-mode pending ops while online", () => {
    // The pre-fix bug: logged-out ops never drain, so the banner
    // latched on forever in local mode.
    expect(store.bannerVisible(true, false, 5, false)).toBe(false);
    expect(store.bannerVisible(true, false, 5, true)).toBe(false);
  });

  it("shows for a stuck signed-in backlog, hides once drained", () => {
    expect(store.bannerVisible(true, true, 2, true)).toBe(true);
    expect(store.bannerVisible(true, true, 0, true)).toBe(false);
    expect(store.bannerVisible(true, true, 2, false)).toBe(false);
  });
});

describe("F3: local recurrence spawn", () => {
  beforeAll(async () => {
    store.setSignedIn(false);
    await store.clearAllLocal();
  });

  it("spawns next week's occurrence when a local weekly task is completed", async () => {
    const first = await store.createTaskLocal({
      ...BASE,
      title: "Weekly report",
      dueAt: "2026-11-30T09:00:00.000Z",
      recurrence: { freq: "weekly", interval: 1 },
    });
    await store.updateTaskLocal(first.id, { done: true });
    const all = await store.allTasks();
    const completed = all.find((t) => t.id === first.id);
    const spawned = all.find((t) => t.id !== first.id && t.title === "Weekly report");
    expect(completed?.done).toBe(true);
    // The rule moves to the new instance (idempotent spawn).
    expect(completed?.recurrence).toBeNull();
    expect(spawned).toBeDefined();
    expect(spawned?.done).toBe(false);
    expect(spawned?.recurrence).toEqual({ freq: "weekly", interval: 1 });
    expect(spawned?.seriesId).toBe(first.id);
    expect(spawned?.dueAt).toBe("2026-12-07T09:00:00.000Z");
  });

  it("does not spawn again when an already-done task is re-saved", async () => {
    const all = await store.allTasks();
    const completed = all.find((t) => t.title === "Weekly report" && t.done);
    await store.updateTaskLocal(completed!.id, { notes: "edited" });
    const after = await store.allTasks();
    expect(after.filter((t) => t.title === "Weekly report")).toHaveLength(2);
  });

  it("does not spawn locally for account tasks (the server spawns on sync)", async () => {
    store.setSignedIn(true);
    const t = await store.createTaskLocal({
      ...BASE,
      title: "Account weekly",
      dueAt: "2026-11-30T09:00:00.000Z",
      recurrence: { freq: "weekly", interval: 1 },
    });
    await store.updateTaskLocal(t.id, { done: true });
    const all = await store.allTasks();
    expect(all.filter((x) => x.title === "Account weekly")).toHaveLength(1);
    store.setSignedIn(false);
  });
});

describe("F5: chat history persistence", () => {
  it("saves and reloads messages in order", async () => {
    await store.saveChatMessage("user", "Buy milk tomorrow");
    await store.saveChatMessage("assistant", "Added: Buy milk");
    const msgs = await store.loadChatMessages();
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "Buy milk tomorrow"],
      ["assistant", "Added: Buy milk"],
    ]);
  });
});
