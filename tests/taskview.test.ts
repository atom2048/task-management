// F7: subtasks render only under their parent and only when they
// pass the active filters themselves — an untagged subtask must not
// leak into a tag-filtered list.
import { describe, expect, it } from "vitest";
import { assembleVisible, type ViewCriteria } from "../src/client/taskview";
import type { Task } from "../src/shared/types";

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

const base: ViewCriteria = {
  filter: "all",
  tagFilter: null,
  searchQuery: "",
  todayLocal: "2026-11-29",
  nowIso: "2026-11-29T03:00:00.000Z",
  localDateOf: (iso) => iso.slice(0, 10),
};

describe("assembleVisible", () => {
  it("nests subtasks under their parent when unfiltered", () => {
    const parent = task({ title: "Parent" });
    const kid = task({ title: "Kid", parentId: parent.id });
    const groups = assembleVisible([parent, kid], base);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.children.map((t) => t.id)).toEqual([kid.id]);
  });

  it("F7: hides an untagged subtask from a tag-filtered list", () => {
    const parent = task({ title: "Parent", tagIds: ["tag-1"] });
    const kid = task({ title: "Kid", parentId: parent.id, tagIds: [] });
    const groups = assembleVisible([parent, kid], { ...base, tagFilter: "tag-1" });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.task.id).toBe(parent.id);
    expect(groups[0]?.children).toHaveLength(0);
  });

  it("keeps a matching subtask reachable under a non-matching parent", () => {
    const parent = task({ title: "Parent", tagIds: [] });
    const kid = task({ title: "Kid", parentId: parent.id, tagIds: ["tag-1"] });
    const groups = assembleVisible([parent, kid], { ...base, tagFilter: "tag-1" });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.children.map((t) => t.id)).toEqual([kid.id]);
  });

  it("applies the status filter to subtasks too", () => {
    const parent = task({ title: "Parent", done: true });
    const openKid = task({ title: "Open kid", parentId: parent.id, done: false });
    const doneKid = task({ title: "Done kid", parentId: parent.id, done: true });
    const groups = assembleVisible([parent, openKid, doneKid], { ...base, filter: "done" });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.children.map((t) => t.title)).toEqual(["Done kid"]);
  });

  it("never floats a subtask at the top level", () => {
    const kid = task({ title: "Orphan kid", parentId: "missing-parent" });
    const groups = assembleVisible([kid], base);
    expect(groups).toHaveLength(0);
  });
});
