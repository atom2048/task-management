// F6/F2: the local chat engine mirrors the server executor —
// intents act on tasks, duplicates are skipped, destructive or
// ambiguous requests require confirmation instead of executing or
// silently becoming new tasks.
import { describe, expect, it } from "vitest";
import { planLocalChat } from "../src/client/localchat";
import { localToUtcIso } from "../src/shared/datetime";
import type { Task } from "../src/shared/types";

const TZ = "Asia/Tokyo";
const NOW = new Date("2026-11-29T03:00:00.000Z"); // Sun 12:00 JST

let seq = 0;
function task(partial: Partial<Task>): Task {
  seq += 1;
  return {
    id: `task-${seq}`,
    userId: "local",
    title: "Untitled",
    notes: null,
    dueAt: null,
    dueHasTime: true,
    priority: "none",
    category: "other",
    done: false,
    source: "manual",
    parentId: null,
    recurrence: null,
    seriesId: null,
    tagIds: [],
    remindAt: null,
    deletedAt: null,
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    ...partial,
  };
}

const plan = (message: string, tasks: Task[]) =>
  planLocalChat(message, tasks, "en", TZ, NOW);

describe("create + F2 duplicate detection", () => {
  it("creates a task from a plain statement", () => {
    const res = plan("Buy milk tomorrow", []);
    expect(res.effects).toHaveLength(1);
    expect(res.effects[0]?.kind).toBe("create");
    expect(res.text).toContain("Buy milk");
  });

  it("skips an identical re-send instead of doubling the task", () => {
    const first = plan("Buy milk tomorrow", []);
    const draft = first.effects[0]?.kind === "create" ? first.effects[0].drafts[0] : undefined;
    expect(draft).toBeDefined();
    const existing = task({
      title: draft!.title,
      dueAt: draft!.dueLocal ? localToUtcIso(draft!.dueLocal, TZ) : null,
    });
    const second = plan("Buy milk tomorrow", [existing]);
    expect(second.effects).toHaveLength(0);
    expect(second.text).toContain("already existed");
  });

  it("does not treat the same title on another day as a duplicate", () => {
    const existing = task({ title: "Buy milk", dueAt: "2026-12-05T00:00:00.000Z" });
    const res = plan("Buy milk tomorrow", [existing]);
    expect(res.effects[0]?.kind).toBe("create");
  });
});

describe("conversational operations", () => {
  it("completes a uniquely matching task immediately", () => {
    const milk = task({ title: "Buy milk" });
    const res = plan("Complete buy milk", [milk]);
    expect(res.pending).toBeNull();
    expect(res.effects).toEqual([{ kind: "complete", taskIds: [milk.id] }]);
    expect(res.text).toContain("Completed 1");
  });

  it("asks for clarification instead of acting on an ambiguous target", () => {
    const a = task({ title: "Buy milk" });
    const b = task({ title: "Buy milkshake" });
    const res = plan("Complete buy milk", [a, b]);
    expect(res.effects).toHaveLength(0);
    expect(res.pending?.effect.kind).toBe("complete");
    expect(res.text).toContain("Which task do you mean");
  });

  it("never deletes without confirmation", () => {
    const milk = task({ title: "Buy milk" });
    const res = plan("Delete buy milk", [milk]);
    expect(res.effects).toHaveLength(0);
    expect(res.pending?.effect).toEqual({ kind: "delete", taskIds: [milk.id] });
    expect(res.text).toContain("Delete 1 task(s)");
  });

  it("bulk delete (all) is a single confirmed effect", () => {
    const a = task({ title: "One" });
    const b = task({ title: "Two", done: true });
    const res = plan("Delete all tasks", [a, b]);
    expect(res.effects).toHaveLength(0);
    expect(res.pending?.effect.kind).toBe("delete");
    expect(
      res.pending?.effect.kind === "delete" ? res.pending.effect.taskIds : [],
    ).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it("postpones a unique target to tomorrow by default", () => {
    const milk = task({ title: "Buy milk", dueAt: "2026-11-29T03:00:00.000Z" });
    const res = plan("Postpone buy milk", [milk]);
    expect(res.pending).toBeNull();
    const eff = res.effects[0];
    expect(eff?.kind).toBe("postpone");
    if (eff?.kind === "postpone") expect(eff.dueLocal.startsWith("2026-11-30")).toBe(true);
    expect(res.text).toContain("Moved 1");
  });

  it("reports not-found instead of creating a task from a command", () => {
    const res = plan("Complete buy milk", []);
    expect(res.effects).toHaveLength(0);
    expect(res.pending).toBeNull();
    expect(res.text).toContain("couldn't find a matching task");
  });

  it("answers today's agenda from local tasks", () => {
    const milk = task({ title: "Buy milk", dueAt: "2026-11-29T03:00:00.000Z" });
    const res = plan("What's on today?", [milk]);
    expect(res.effects).toHaveLength(0);
    expect(res.text).toContain("Buy milk");
    const empty = plan("What's on today?", []);
    expect(empty.text).toContain("Nothing is scheduled");
  });

  it("proposes a priority order, overdue and high priority first", () => {
    const low = task({ title: "Low thing", priority: "low", dueAt: "2026-12-01T00:00:00.000Z" });
    const high = task({ title: "High thing", priority: "high", dueAt: "2026-11-28T00:00:00.000Z" });
    const res = plan("What should I do first?", [low, high]);
    expect(res.text.indexOf("High thing")).toBeLessThan(res.text.indexOf("Low thing"));
  });

  it("routes undo to the undo effect", () => {
    const res = plan("Undo", []);
    expect(res.undo).toBe(true);
    expect(res.effects).toEqual([{ kind: "undo" }]);
  });
});
