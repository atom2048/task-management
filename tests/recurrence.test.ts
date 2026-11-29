import { describe, expect, it } from "vitest";
import { buildNextOccurrence, nextOccurrence, parseRecurrence } from "../src/shared/recurrence";
import type { Task } from "../src/shared/types";

describe("parseRecurrence", () => {
  it("accepts valid rules and clamps interval", () => {
    expect(parseRecurrence({ freq: "daily" })).toEqual({ freq: "daily", interval: 1 });
    expect(parseRecurrence({ freq: "weekly", interval: 99 })?.interval).toBe(52);
    expect(parseRecurrence('{"freq":"monthly","interval":2}')).toEqual({
      freq: "monthly",
      interval: 2,
    });
  });
  it("rejects invalid input", () => {
    expect(parseRecurrence(null)).toBeNull();
    expect(parseRecurrence("nope")).toBeNull();
    expect(parseRecurrence({ freq: "hourly" })).toBeNull();
    expect(parseRecurrence(42)).toBeNull();
  });
  it("sanitizes weekdays", () => {
    expect(parseRecurrence({ freq: "weekly", weekdays: [5, 1, 1, 9, -1] })?.weekdays).toEqual([1, 5]);
  });
});

describe("nextOccurrence", () => {
  // 2026-11-27 is a Friday.
  const fri = { year: 2026, month: 11, day: 27 };
  it("daily with interval", () => {
    expect(nextOccurrence({ freq: "daily", interval: 1 }, fri)).toEqual({ year: 2026, month: 11, day: 28 });
    expect(nextOccurrence({ freq: "daily", interval: 3 }, fri)).toEqual({ year: 2026, month: 11, day: 30 });
  });
  it("weekly plain", () => {
    expect(nextOccurrence({ freq: "weekly", interval: 1 }, fri)).toEqual({ year: 2026, month: 12, day: 4 });
    expect(nextOccurrence({ freq: "weekly", interval: 2 }, fri)).toEqual({ year: 2026, month: 12, day: 11 });
  });
  it("weekly with weekdays picks the next listed day, then wraps with interval", () => {
    // Mon(1) + Fri(5): from Friday, next is Monday (+3).
    expect(nextOccurrence({ freq: "weekly", interval: 1, weekdays: [1, 5] }, fri)).toEqual({
      year: 2026, month: 11, day: 30,
    });
    // From Wednesday with Mon/Fri list: Friday is later this week (+2).
    const wed = { year: 2026, month: 11, day: 25 };
    expect(nextOccurrence({ freq: "weekly", interval: 1, weekdays: [1, 5] }, wed)).toEqual({
      year: 2026, month: 11, day: 27,
    });
    // Interval 2 wrap: from Friday of an active week, the next active
    // week is 2 weeks later; its Monday is 2026-12-07.
    expect(nextOccurrence({ freq: "weekly", interval: 2, weekdays: [1, 5] }, fri)).toEqual({
      year: 2026, month: 12, day: 7,
    });
  });
  it("monthly clamps to month end", () => {
    expect(nextOccurrence({ freq: "monthly", interval: 1 }, { year: 2026, month: 1, day: 31 })).toEqual({
      year: 2026, month: 2, day: 28,
    });
    expect(nextOccurrence({ freq: "monthly", interval: 1 }, fri)).toEqual({ year: 2026, month: 12, day: 27 });
  });
  it("yearly handles leap day", () => {
    expect(nextOccurrence({ freq: "yearly", interval: 1 }, { year: 2028, month: 2, day: 29 })).toEqual({
      year: 2029, month: 2, day: 28,
    });
  });
});

describe("buildNextOccurrence (F3 spawn fields)", () => {
  const base: Task = {
    id: "first-1",
    userId: "local",
    title: "Weekly report",
    notes: null,
    dueAt: "2026-11-30T09:00:00.000Z",
    dueHasTime: true,
    priority: "none",
    category: "other",
    done: false,
    source: "manual",
    parentId: null,
    recurrence: { freq: "weekly", interval: 1 },
    seriesId: null,
    tagIds: [],
    remindAt: "2026-11-30T08:00:00.000Z",
    deletedAt: null,
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
  };

  it("computes the next due from the scheduled date and shifts the reminder by the same offset", () => {
    const out = buildNextOccurrence(base, "UTC");
    expect(out?.dueAt).toBe("2026-12-07T09:00:00.000Z");
    expect(out?.remindAt).toBe("2026-12-07T08:00:00.000Z");
    expect(out?.seriesId).toBe("first-1");
  });

  it("keeps an existing series id and returns null without a rule or due date", () => {
    expect(buildNextOccurrence({ ...base, seriesId: "series-9" }, "UTC")?.seriesId).toBe("series-9");
    expect(buildNextOccurrence({ ...base, recurrence: null }, "UTC")).toBeNull();
    expect(buildNextOccurrence({ ...base, dueAt: null }, "UTC")).toBeNull();
  });
});
