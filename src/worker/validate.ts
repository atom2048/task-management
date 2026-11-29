// Sanitization of untrusted task payloads (REST bodies, sync ops).
// Every field is type-checked and length-capped; unknown values fall
// back to safe defaults instead of reaching the database.

import { localToUtcIso } from "../shared/datetime";
import { parseRecurrence } from "../shared/recurrence";
import { CATEGORIES, type Category, type Priority } from "../shared/types";
import type { TaskInput } from "./tasks";

const PRIORITIES: readonly string[] = ["high", "medium", "low", "none"];
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function isoOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || !ISO_RE.test(v)) return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

export function sanitizeTitle(v: unknown): string {
  return typeof v === "string" ? v.trim().slice(0, 200) : "";
}

/**
 * Build a TaskInput patch from an untrusted object. Only keys present
 * in the input appear in the patch. `timezone` converts dueLocal.
 */
export function sanitizeTaskPatch(raw: Record<string, unknown>): Partial<TaskInput> {
  const patch: Partial<TaskInput> = {};
  const timeZone = typeof raw.timezone === "string" ? raw.timezone : "UTC";
  if ("title" in raw) patch.title = sanitizeTitle(raw.title);
  if ("notes" in raw) {
    patch.notes =
      raw.notes === null
        ? null
        : typeof raw.notes === "string"
          ? raw.notes.slice(0, 1000)
          : null;
  }
  if ("dueAt" in raw) {
    patch.dueAt = isoOrNull(raw.dueAt);
  } else if ("dueLocal" in raw) {
    if (raw.dueLocal === null) patch.dueAt = null;
    else if (typeof raw.dueLocal === "string") {
      try {
        patch.dueAt = localToUtcIso(raw.dueLocal, timeZone);
      } catch {
        patch.dueAt = null;
      }
    }
  }
  if ("dueHasTime" in raw) patch.dueHasTime = raw.dueHasTime !== false;
  if ("priority" in raw) {
    patch.priority = (PRIORITIES.includes(raw.priority as string)
      ? raw.priority
      : "none") as Priority;
  }
  if ("category" in raw) {
    patch.category = ((CATEGORIES as readonly string[]).includes(raw.category as string)
      ? raw.category
      : "other") as Category;
  }
  if ("done" in raw) patch.done = raw.done === true;
  if ("parentId" in raw) patch.parentId = isUuid(raw.parentId) ? raw.parentId : null;
  if ("recurrence" in raw) patch.recurrence = parseRecurrence(raw.recurrence);
  if ("seriesId" in raw) patch.seriesId = isUuid(raw.seriesId) ? raw.seriesId : null;
  if ("tagIds" in raw && Array.isArray(raw.tagIds)) {
    patch.tagIds = raw.tagIds.filter(isUuid).slice(0, 20);
  }
  if ("remindAt" in raw) patch.remindAt = isoOrNull(raw.remindAt);
  return patch;
}

/** Full TaskInput for creates: fills defaults for missing fields. */
export function sanitizeTaskInput(raw: Record<string, unknown>): TaskInput | null {
  const patch = sanitizeTaskPatch(raw);
  if (!patch.title) return null;
  return {
    title: patch.title,
    notes: patch.notes ?? null,
    dueAt: patch.dueAt ?? null,
    dueHasTime: patch.dueHasTime ?? true,
    priority: patch.priority ?? "none",
    category: patch.category ?? "other",
    done: patch.done ?? false,
    parentId: patch.parentId ?? null,
    recurrence: patch.recurrence ?? null,
    seriesId: patch.seriesId ?? null,
    tagIds: patch.tagIds ?? [],
    remindAt: patch.remindAt ?? null,
  };
}
