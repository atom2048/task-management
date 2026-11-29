// F2: the shared duplicate rule (normalized title + due day among
// open tasks), used identically by the server executor and the
// client's local mode.
import { describe, expect, it } from "vitest";
import { partitionDrafts } from "../src/shared/dedupe";
import type { Task, TaskDraft } from "../src/shared/types";

const TZ = "Asia/Tokyo";

function existing(title: string, dueAt: string | null): Task {
  return {
    id: `id-${title}-${dueAt}`,
    userId: "u",
    title,
    notes: null,
    dueAt,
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
  };
}

function draft(title: string, dueLocal: string | null): TaskDraft {
  return { title, dueLocal, dueHasTime: true, priority: "none", category: "other", notes: null };
}

describe("partitionDrafts", () => {
  it("flags the same title on the same due day (time differs)", () => {
    const open = [existing("Buy milk", "2026-11-30T00:00:00.000Z")]; // Nov 30 09:00 JST
    const { fresh, duplicates } = partitionDrafts(open, [draft("buy milk!", "2026-11-30T18:00")], TZ);
    expect(fresh).toHaveLength(0);
    expect(duplicates).toHaveLength(1);
  });

  it("allows the same title on a different day", () => {
    const open = [existing("Buy milk", "2026-11-30T00:00:00.000Z")];
    const { fresh, duplicates } = partitionDrafts(open, [draft("Buy milk", "2026-12-01T09:00")], TZ);
    expect(fresh).toHaveLength(1);
    expect(duplicates).toHaveLength(0);
  });

  it("treats two dateless tasks with the same title as duplicates", () => {
    const open = [existing("Call mom", null)];
    const { duplicates } = partitionDrafts(open, [draft("Call mom", null)], TZ);
    expect(duplicates).toHaveLength(1);
  });

  it("dedupes within the batch itself", () => {
    const { fresh, duplicates } = partitionDrafts(
      [],
      [draft("Buy milk", "2026-11-30T09:00"), draft("Buy milk", "2026-11-30T09:00")],
      TZ,
    );
    expect(fresh).toHaveLength(1);
    expect(duplicates).toHaveLength(1);
  });
});
