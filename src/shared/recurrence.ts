// Recurrence rules for repeating tasks.
//
// A rule is stored as JSON on the task row:
//   { "freq": "daily"|"weekly"|"monthly"|"yearly",
//     "interval": 1..52 (default 1),
//     "weekdays": [0..6]            // weekly only; empty = same weekday
//   }
//
// Completing a recurring task spawns the next occurrence: the next due
// date is computed from the *scheduled* due date (not the completion
// time), so a task completed late does not drift its own schedule.

import {
  addDays,
  localToUtcIso,
  utcIsoToLocal,
  weekdayOf,
  type LocalDate,
} from "./datetime";
import type { Task } from "./types";

export interface RecurrenceRule {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  weekdays?: number[];
}

const FREQS = ["daily", "weekly", "monthly", "yearly"] as const;

export function parseRecurrence(raw: unknown): RecurrenceRule | null {
  if (raw === null || raw === undefined) return null;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof obj !== "object" || obj === null) return null;
  const o = obj as Record<string, unknown>;
  if (!(FREQS as readonly string[]).includes(o.freq as string)) return null;
  const interval =
    typeof o.interval === "number" && Number.isFinite(o.interval)
      ? Math.min(52, Math.max(1, Math.floor(o.interval)))
      : 1;
  let weekdays: number[] | undefined;
  if (Array.isArray(o.weekdays)) {
    weekdays = [...new Set(o.weekdays.filter(
      (d): d is number => typeof d === "number" && d >= 0 && d <= 6,
    ))].sort((a, b) => a - b);
    if (weekdays.length === 0) weekdays = undefined;
  }
  return { freq: o.freq as RecurrenceRule["freq"], interval, ...(weekdays ? { weekdays } : {}) };
}

export function serializeRecurrence(rule: RecurrenceRule | null): string | null {
  return rule ? JSON.stringify(rule) : null;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addMonths(d: LocalDate, months: number): LocalDate {
  const total = d.year * 12 + (d.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const day = Math.min(d.day, daysInMonth(year, month));
  return { year, month, day };
}

/** The next occurrence date strictly after `from`, per the rule. */
export function nextOccurrence(rule: RecurrenceRule, from: LocalDate): LocalDate {
  switch (rule.freq) {
    case "daily":
      return addDays(from, rule.interval);
    case "weekly": {
      const days = rule.weekdays;
      if (days && days.length > 0) {
        // Remaining listed weekdays this week occur first; after the
        // last one, the series wraps to the first listed weekday of
        // the next active week (interval weeks later).
        const cur = weekdayOf(from);
        const later = days.find((d) => d > cur);
        if (later !== undefined) return addDays(from, later - cur);
        return addDays(from, 7 * rule.interval - cur + (days[0] as number));
      }
      return addDays(from, 7 * rule.interval);
    }
    case "monthly":
      return addMonths(from, rule.interval);
    case "yearly":
      return addMonths(from, rule.interval * 12);
  }
}

/**
 * Compute the next occurrence's scheduling fields for a recurring
 * task being completed, mirroring the server's spawn semantics: the
 * next due date comes from the *scheduled* due date (no drift), the
 * wall-clock time is kept, the reminder keeps its offset from the due
 * instant, and the series id is the first instance's id. Returns null
 * when the task is not a completable recurring instance. The caller
 * creates the new task and clears the completed one's rule (which is
 * what makes the spawn idempotent).
 */
export function buildNextOccurrence(
  task: Task,
  timeZone: string,
): { dueAt: string; remindAt: string | null; seriesId: string } | null {
  const rule = parseRecurrence(task.recurrence);
  if (!rule || !task.dueAt) return null;
  const local = utcIsoToLocal(task.dueAt, timeZone);
  const [datePart, timePart] = local.split("T") as [string, string];
  const [y, mo, d] = datePart.split("-").map(Number) as [number, number, number];
  const next = nextOccurrence(rule, { year: y, month: mo, day: d });
  const pad = (n: number) => String(n).padStart(2, "0");
  const nextLocal = `${next.year}-${pad(next.month)}-${pad(next.day)}T${timePart}`;
  const dueAt = localToUtcIso(nextLocal, timeZone);
  let remindAt: string | null = null;
  if (task.remindAt) {
    const delta = new Date(task.dueAt).getTime() - new Date(task.remindAt).getTime();
    remindAt = new Date(new Date(dueAt).getTime() - delta).toISOString();
  }
  return { dueAt, remindAt, seriesId: task.seriesId ?? task.id };
}
