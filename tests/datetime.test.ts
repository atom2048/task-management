import { describe, expect, it } from "vitest";
import {
  localToUtcIso,
  todayIn,
  utcIsoToLocal,
  zonedParts,
  zonedTimeToUtc,
} from "../src/shared/datetime";

describe("zonedParts / todayIn", () => {
  it("resolves Tokyo wall clock", () => {
    const now = new Date("2026-11-29T03:00:00Z"); // 12:00 JST, Sunday
    const p = zonedParts(now, "Asia/Tokyo");
    expect([p.year, p.month, p.day, p.hour]).toEqual([2026, 11, 29, 12]);
    expect(p.weekday).toBe(0);
    expect(todayIn(now, "Asia/Tokyo")).toEqual({ year: 2026, month: 11, day: 29 });
  });

  it("resolves New York wall clock across the date line", () => {
    const now = new Date("2026-11-29T03:00:00Z"); // 22:00 EST, Nov 28
    const p = zonedParts(now, "America/New_York");
    expect([p.year, p.month, p.day, p.hour]).toEqual([2026, 11, 28, 22]);
  });
});

describe("local <-> UTC conversion", () => {
  it("converts Tokyo local time to UTC", () => {
    expect(localToUtcIso("2026-11-30T09:00", "Asia/Tokyo")).toBe("2026-11-30T00:00:00.000Z");
  });

  it("converts New York local time during DST (EDT, UTC-4)", () => {
    expect(localToUtcIso("2026-07-01T09:00", "America/New_York")).toBe("2026-07-01T13:00:00.000Z");
  });

  it("converts New York local time outside DST (EST, UTC-5)", () => {
    expect(localToUtcIso("2026-01-15T09:00", "America/New_York")).toBe("2026-01-15T14:00:00.000Z");
  });

  it("round-trips through utcIsoToLocal", () => {
    const iso = localToUtcIso("2027-02-03T18:45", "Asia/Tokyo");
    expect(utcIsoToLocal(iso, "Asia/Tokyo")).toBe("2027-02-03T18:45");
  });

  it("zonedTimeToUtc defaults to 09:00", () => {
    const d = zonedTimeToUtc({ year: 2026, month: 12, day: 1 }, "Asia/Tokyo");
    expect(d.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});
