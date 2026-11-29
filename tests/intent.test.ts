import { describe, expect, it } from "vitest";
import { fallbackIntent, validatePlan } from "../src/shared/intent";
import { resolveTargets } from "../src/worker/targets";
import type { Task } from "../src/shared/types";

describe("validatePlan", () => {
  it("sanitizes an untrusted plan", () => {
    const plan = validatePlan({
      action: "delete",
      tasks: [{ title: " x ", due_local: "bad", due_has_time: false, priority: "MAX", category: "nope", notes: 5 }],
      target_query: "milk",
      target_indexes: [0, -1, 2.5, 3],
      scope: "everything",
      due_local: null,
      due_has_time: true,
      new_title: null,
      new_priority: "urgent",
      new_category: null,
      reply: "hi",
    });
    expect(plan.action).toBe("delete");
    expect(plan.tasks[0]?.title).toBe("x");
    expect(plan.tasks[0]?.dueLocal).toBeNull();
    expect(plan.tasks[0]?.priority).toBe("none");
    expect(plan.tasks[0]?.category).toBe("other");
    expect(plan.targetIndexes).toEqual([0, 3]);
    expect(plan.scope).toBe("matching");
    expect(plan.newPriority).toBeNull();
  });
  it("throws on non-objects", () => {
    expect(() => validatePlan("nope")).toThrow();
    expect(() => validatePlan(null)).toThrow();
  });
});

describe("fallbackIntent", () => {
  it("detects English commands", () => {
    expect(fallbackIntent("undo", "en").action).toBe("undo");
    expect(fallbackIntent("mark Buy milk as done", "en").action).toBe("complete");
    expect(fallbackIntent("delete the report task", "en").action).toBe("delete");
    expect(fallbackIntent("postpone the meeting to Friday", "en").action).toBe("postpone");
    expect(fallbackIntent("what do I have today?", "en").action).toBe("today");
    expect(fallbackIntent("find my dentist tasks", "en").action).toBe("search");
    expect(fallbackIntent("Buy milk tomorrow", "en").action).toBe("create");
  });
  it("extracts the target text", () => {
    const plan = fallbackIntent("mark Buy milk as done", "en");
    expect(plan.targetQuery.toLowerCase()).toContain("buy milk");
  });
  it("detects Japanese commands", () => {
    expect(fallbackIntent("元に戻して", "ja").action).toBe("undo");
    expect(fallbackIntent("レポートを完了にして", "ja").action).toBe("complete");
    expect(fallbackIntent("牛乳を削除して", "ja").action).toBe("delete");
    expect(fallbackIntent("今日の予定は？", "ja").action).toBe("today");
    expect(fallbackIntent("明日レポート提出", "ja").action).toBe("create");
  });
  it("detects core commands in other locales", () => {
    expect(fallbackIntent("deshacer", "es").action).toBe("undo");
    expect(fallbackIntent("elimina la tarea del informe", "es").action).toBe("delete");
    expect(fallbackIntent("lösche den Bericht", "de").action).toBe("delete");
    expect(fallbackIntent("보고서 삭제해줘", "ko").action).toBe("delete");
    expect(fallbackIntent("删除报告任务", "zh-Hans").action).toBe("delete");
    expect(fallbackIntent("احذف مهمة التقرير", "ar").action).toBe("delete");
    expect(fallbackIntent("hapus tugas laporan", "id").action).toBe("delete");
  });
});

const mkTask = (id: string, title: string): Task => ({
  id,
  userId: "u",
  title,
  notes: null,
  dueAt: null,
  dueHasTime: true,
  priority: "none",
  category: "other",
  done: false,
  source: "chat",
  parentId: null,
  recurrence: null,
  seriesId: null,
  deletedAt: null,
  remindAt: null,
  tagIds: [],
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
});

describe("resolveTargets", () => {
  const summary = [mkTask("1", "Buy milk"), mkTask("2", "Buy bread"), mkTask("3", "Write report")];
  it("prefers explicit indexes", () => {
    const res = resolveTargets(summary, [2], "");
    expect(res.matches.map((t) => t.id)).toEqual(["3"]);
  });
  it("matches by normalized substring", () => {
    const res = resolveTargets(summary, [], "write report");
    expect(res.matches.map((t) => t.id)).toEqual(["3"]);
    expect(res.ambiguous).toBe(false);
  });
  it("flags near-ties as ambiguous", () => {
    const res = resolveTargets(summary, [], "buy");
    expect(res.matches.length).toBe(2);
    expect(res.ambiguous).toBe(true);
  });
  it("returns no matches for unknown targets", () => {
    expect(resolveTargets(summary, [], "dentist").matches).toEqual([]);
  });
});
