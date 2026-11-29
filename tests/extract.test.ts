import { describe, expect, it } from "vitest";
import { fallbackExtract, parseDue, validateExtraction } from "../src/shared/extract";

// Sunday 2026-11-29 12:00 JST.
const NOW = new Date("2026-11-29T03:00:00Z");
const TZ = "Asia/Tokyo";

describe("validateExtraction", () => {
  it("accepts a well-formed payload", () => {
    const out = validateExtraction({
      tasks: [
        {
          title: "Submit report",
          due_local: "2026-12-04T09:00",
          priority: "high",
          category: "work",
          notes: null,
        },
      ],
      reply: "Added it.",
    });
    expect(out.tasks).toHaveLength(1);
    expect(out.tasks[0]?.dueLocal).toBe("2026-12-04T09:00");
    expect(out.reply).toBe("Added it.");
  });

  it("drops invalid due dates and coerces bad enums", () => {
    const out = validateExtraction({
      tasks: [
        {
          title: "X",
          due_local: "2026-02-30T09:00", // not a real date
          priority: "super",
          category: "fun",
          notes: 42,
        },
      ],
      reply: "",
    });
    expect(out.tasks[0]?.dueLocal).toBeNull();
    expect(out.tasks[0]?.priority).toBe("none");
    expect(out.tasks[0]?.category).toBe("other");
    expect(out.tasks[0]?.notes).toBeNull();
  });

  it("skips empty titles and rejects non-objects", () => {
    const out = validateExtraction({ tasks: [{ title: "  " }, { title: "ok" }], reply: "" });
    expect(out.tasks.map((t) => t.title)).toEqual(["ok"]);
    expect(() => validateExtraction("nope")).toThrow();
    expect(() => validateExtraction({})).toThrow();
  });
});

describe("parseDue", () => {
  it("parses tomorrow (EN) with a time", () => {
    expect(parseDue("call mom tomorrow at 5pm", NOW, TZ)?.local).toBe("2026-11-30T17:00");
  });

  it("parses 明日 (JA)", () => {
    expect(parseDue("明日レポート提出", NOW, TZ)?.local).toBe("2026-11-30T09:00");
  });

  it("parses bare weekday as this week's occurrence", () => {
    expect(parseDue("meeting on Friday", NOW, TZ)?.local).toBe("2026-12-04T09:00");
  });

  it("parses next Friday as next week's Friday", () => {
    expect(parseDue("submit next Friday", NOW, TZ)?.local).toBe("2026-12-11T09:00");
  });

  it("parses 来週金曜 (JA next-week weekday)", () => {
    expect(parseDue("来週金曜に会議", NOW, TZ)?.local).toBe("2026-12-11T09:00");
  });

  it("parses explicit dates and JA month/day", () => {
    expect(parseDue("pay rent 2026-12-25", NOW, TZ)?.local).toBe("2026-12-25T09:00");
    expect(parseDue("12月3日に病院", NOW, TZ)?.local).toBe("2026-12-03T09:00");
  });

  it("parses JA time expressions", () => {
    expect(parseDue("明日15時に歯医者", NOW, TZ)?.local).toBe("2026-11-30T15:00");
    expect(parseDue("今日の午後3時に電話", NOW, TZ)?.local).toBe("2026-11-29T15:00");
  });

  it("returns null when no date is present", () => {
    expect(parseDue("water the plants", NOW, TZ)).toBeNull();
  });
});

describe("fallbackExtract", () => {
  it("splits an English message into multiple tasks", () => {
    const drafts = fallbackExtract("Buy milk tomorrow, and call the bank on Friday", NOW, TZ);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]?.title.toLowerCase()).toContain("buy milk");
    expect(drafts[0]?.dueLocal).toBe("2026-11-30T09:00");
    expect(drafts[0]?.category).toBe("shopping");
    expect(drafts[1]?.dueLocal).toBe("2026-12-04T09:00");
    expect(drafts[1]?.category).toBe("finance");
  });

  it("extracts a Japanese task with category and due", () => {
    const drafts = fallbackExtract("明日牛乳を買う", NOW, TZ);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.title).toContain("牛乳");
    expect(drafts[0]?.dueLocal).toBe("2026-11-30T09:00");
    expect(drafts[0]?.category).toBe("shopping");
  });

  it("detects priority keywords in EN and JA", () => {
    expect(fallbackExtract("urgent: fix the server", NOW, TZ)[0]?.priority).toBe("high");
    expect(fallbackExtract("重要な会議の資料を作る", NOW, TZ)[0]?.priority).toBe("high");
  });

  it("keeps undated tasks with a null due date", () => {
    const drafts = fallbackExtract("Water the plants", NOW, TZ);
    expect(drafts[0]?.dueLocal).toBeNull();
    expect(drafts[0]?.title).toBe("Water the plants");
  });

  // F1 regression cases (production E2E, 2026-11-29): removing the
  // date phrase must not leave particles / prepositions / diacritics
  // behind in the title.
  it("F1: strips 明日の and 15時に with their particles", () => {
    const drafts = fallbackExtract("明日の15時に歯医者", NOW, TZ);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.title).toBe("歯医者");
    expect(drafts[0]?.dueLocal).toBe("2026-11-30T15:00");
  });

  it("F1: strips a trailing 'by <weekday>' and priority phrase (EN)", () => {
    const drafts = fallbackExtract("Submit the report by Friday 3pm, high priority", NOW, TZ);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.title).toBe("Submit the report");
    expect(drafts[0]?.priority).toBe("high");
    expect(drafts[0]?.dueLocal).toBe("2026-12-04T15:00");
  });

  it("F1: strips 来週の…までに around a Japanese weekday", () => {
    const drafts = fallbackExtract("来週の月曜までに履歴書を送る", NOW, TZ);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.title).toBe("履歴書を送る");
    expect(drafts[0]?.dueLocal).toBe("2026-12-07T09:00");
  });

  it("F1: strips Arabic tomorrow including its tanwin", () => {
    const drafts = fallbackExtract("غداً حليب", NOW, TZ);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.title).toBe("حليب");
    expect(drafts[0]?.dueLocal).toBe("2026-11-30T09:00");
  });
});
