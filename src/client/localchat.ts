// Local chat engine for logged-out mode (and the offline/timeout
// fallback for signed-in chat). Mirrors the server executor's
// semantics using the same shared building blocks — fallbackIntent
// for intent detection, resolveTargets for target matching,
// partitionDrafts for duplicate detection, fallbackExtract for task
// creation — so a message behaves the same whether or not the user
// is signed in. Pure and DOM-free: it returns the reply text plus a
// list of effects; main.ts applies the effects through the store.
//
// Safety rules mirror the server: destructive or ambiguous requests
// (delete, unclear target, >3 matches) never execute immediately —
// they come back as a `pending` confirmation the UI renders with
// confirm/cancel buttons. Ambiguous requests are never silently
// turned into new tasks.

import { msg, type Locale } from "../shared/catalog";
import { fallbackExtract } from "../shared/extract";
import { fallbackIntent, fallbackPostponeDue } from "../shared/intent";
import { partitionDrafts } from "../shared/dedupe";
import { resolveTargets } from "../shared/targets";
import { localToUtcIso, utcIsoToLocal } from "../shared/datetime";
import type { Task, TaskDraft } from "../shared/types";

export type LocalEffect =
  | { kind: "create"; drafts: TaskDraft[] }
  | { kind: "complete"; taskIds: string[] }
  | { kind: "delete"; taskIds: string[] }
  | { kind: "postpone"; taskIds: string[]; dueLocal: string; dueHasTime: boolean }
  | { kind: "undo" };

export interface LocalPending {
  /** Confirmation prompt shown with confirm/cancel buttons. */
  text: string;
  effect: LocalEffect;
}

export interface LocalReply {
  text: string;
  chips: string[];
  effects: LocalEffect[];
  pending: LocalPending | null;
  /** True when the reply text depends on whether an undo existed. */
  undo: boolean;
}

function titlesOf(tasks: Task[]): string {
  return tasks.map((t) => t.title).join(", ");
}

/** Same ordering the server uses for its target-resolution summary. */
export function summarize(tasks: Task[]): Task[] {
  return [...tasks]
    .sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.dueAt === null && b.dueAt !== null) return 1;
      if (a.dueAt !== null && b.dueAt === null) return -1;
      if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
      return a.updatedAt > b.updatedAt ? -1 : 1;
    })
    .slice(0, 30);
}

function reply(
  text: string,
  partial: Partial<LocalReply> = {},
): LocalReply {
  return { text, chips: [], effects: [], pending: null, undo: false, ...partial };
}

export function planLocalChat(
  message: string,
  tasks: Task[],
  locale: Locale,
  timeZone: string,
  now: Date,
): LocalReply {
  const plan = fallbackIntent(message, locale);
  const open = tasks.filter((t) => !t.done);
  const summary = summarize(tasks);
  const m = (key: string, params: Record<string, string | number> = {}) =>
    msg(locale, key, params);

  switch (plan.action) {
    case "undo":
      return reply("", { effects: [{ kind: "undo" }], undo: true });

    case "help":
    case "none":
      return reply(m("srv.help"));

    case "today": {
      const todayStr = utcIsoToLocal(now.toISOString(), timeZone).slice(0, 10);
      const overdue = open.filter(
        (t) => t.dueAt !== null && t.dueAt < now.toISOString(),
      );
      const dueToday = open.filter(
        (t) =>
          t.dueAt !== null &&
          utcIsoToLocal(t.dueAt, timeZone).slice(0, 10) === todayStr &&
          !overdue.includes(t),
      );
      const all = [...overdue, ...dueToday];
      if (all.length === 0) return reply(m("srv.agendaEmpty"));
      return reply(`${m("srv.agendaTitle")} ${titlesOf(all)}`, {
        chips: all.map((t) => t.title),
      });
    }

    case "priority": {
      const weight = { high: 3, medium: 2, low: 1, none: 0 } as const;
      const ranked = [...open].sort((a, b) => {
        const aOver = a.dueAt !== null && a.dueAt < now.toISOString() ? 1 : 0;
        const bOver = b.dueAt !== null && b.dueAt < now.toISOString() ? 1 : 0;
        if (aOver !== bOver) return bOver - aOver;
        if (weight[a.priority] !== weight[b.priority])
          return weight[b.priority] - weight[a.priority];
        if (a.dueAt === null && b.dueAt !== null) return 1;
        if (a.dueAt !== null && b.dueAt === null) return -1;
        if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
        return 0;
      });
      const top = ranked.slice(0, 5);
      if (top.length === 0) return reply(m("srv.agendaEmpty"));
      return reply(
        m("srv.priorityProposal", {
          titles: top.map((t, i) => `${i + 1}. ${t.title}`).join(", "),
        }),
        { chips: top.map((t) => t.title) },
      );
    }

    case "search": {
      const res = resolveTargets(summary, [], plan.targetQuery);
      if (res.matches.length === 0) return reply(m("srv.searchNone"));
      const found = res.matches.slice(0, 20);
      return reply(
        m("srv.searchFound", { count: found.length, titles: titlesOf(found.slice(0, 10)) }),
        { chips: found.map((t) => t.title) },
      );
    }

    case "create": {
      const drafts = fallbackExtract(message, now, timeZone);
      const { fresh, duplicates } = partitionDrafts(open, drafts, timeZone);
      const effects: LocalEffect[] =
        fresh.length > 0 ? [{ kind: "create", drafts: fresh }] : [];
      const chips = fresh.map((d) => d.title);
      if (fresh.length === 0 && duplicates.length === 0) return reply(m("srv.noTask"));
      let text = "";
      if (fresh.length > 0) {
        text = m(fresh.length === 1 ? "srv.addedOne" : "srv.addedMany", {
          titles: chips.join(", "),
          count: fresh.length,
        });
      }
      if (duplicates.length > 0) {
        const skip = m("srv.duplicatesSkipped", { count: duplicates.length });
        text = text ? `${text} ${skip}` : skip;
      }
      return reply(text, { effects, chips });
    }

    case "bulk_complete": {
      const targets = scoped(tasks, plan.scope, summary, plan.targetQuery, timeZone, now).filter(
        (t) => !t.done,
      );
      if (targets.length === 0) return reply(m("srv.notFound"));
      return reply(m("srv.completed", { count: targets.length }), {
        effects: [{ kind: "complete", taskIds: targets.map((t) => t.id) }],
        chips: targets.map((t) => t.title),
      });
    }

    case "delete":
    case "complete":
    case "postpone": {
      // Scoped delete (all / done) is the local bulk_delete: always
      // confirmed, like the server.
      if (plan.action === "delete" && plan.scope !== "matching") {
        const targets = scoped(tasks, plan.scope, summary, plan.targetQuery, timeZone, now);
        if (targets.length === 0) return reply(m("srv.notFound"));
        const key = targets.length <= 5 ? "srv.confirmDelete" : "srv.confirmBulkDelete";
        const text = m(key, { count: targets.length, titles: titlesOf(targets.slice(0, 5)) });
        return reply(text, {
          pending: { text, effect: { kind: "delete", taskIds: targets.map((t) => t.id) } },
        });
      }
      const res = resolveTargets(summary, plan.targetIndexes, plan.targetQuery);
      if (res.matches.length === 0) return reply(m("srv.notFound"));
      const targets = res.matches;
      const effect = targetedEffect(plan.action, targets, message, timeZone, now);
      const needsConfirm =
        plan.action === "delete" || res.ambiguous || targets.length > 3;
      if (needsConfirm) {
        const key = plan.action === "delete" ? "srv.confirmDelete" : "srv.needClarify";
        const text = m(key, { count: targets.length, titles: titlesOf(targets.slice(0, 5)) });
        return reply(text, { pending: { text, effect } });
      }
      return reply(appliedText(plan.action, targets, effect, locale), {
        effects: [effect],
        chips: targets.map((t) => t.title),
      });
    }

    default:
      return reply(m("srv.help"));
  }
}

function scoped(
  tasks: Task[],
  scope: string,
  summary: Task[],
  targetQuery: string,
  timeZone: string,
  now: Date,
): Task[] {
  switch (scope) {
    case "done":
      return tasks.filter((t) => t.done);
    case "overdue":
      return tasks.filter((t) => !t.done && t.dueAt !== null && t.dueAt < now.toISOString());
    case "today": {
      const todayStr = utcIsoToLocal(now.toISOString(), timeZone).slice(0, 10);
      return tasks.filter(
        (t) =>
          !t.done &&
          t.dueAt !== null &&
          utcIsoToLocal(t.dueAt, timeZone).slice(0, 10) === todayStr,
      );
    }
    case "all":
      return tasks;
    default:
      return resolveTargets(summary, [], targetQuery).matches;
  }
}

function targetedEffect(
  action: "complete" | "delete" | "postpone",
  targets: Task[],
  message: string,
  timeZone: string,
  now: Date,
): LocalEffect {
  const taskIds = targets.map((t) => t.id);
  if (action === "complete") return { kind: "complete", taskIds };
  if (action === "delete") return { kind: "delete", taskIds };
  // Postpone: explicit date in the message wins; otherwise +1 day
  // keeping the target's time shape (same rule as the server).
  let due = fallbackPostponeDue(message, now, timeZone);
  if (!due) {
    const t0 = targets[0];
    const base = t0?.dueAt
      ? utcIsoToLocal(t0.dueAt, timeZone)
      : utcIsoToLocal(now.toISOString(), timeZone);
    const [datePart, timePart] = base.split("T") as [string, string];
    const [y, mo, d] = datePart.split("-").map(Number) as [number, number, number];
    const next = new Date(Date.UTC(y, mo - 1, d + 1));
    const pad = (n: number) => String(n).padStart(2, "0");
    due = {
      dueLocal: `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}T${timePart}`,
      dueHasTime: t0?.dueHasTime ?? true,
    };
  }
  return { kind: "postpone", taskIds, dueLocal: due.dueLocal, dueHasTime: due.dueHasTime };
}

function appliedText(
  action: "complete" | "delete" | "postpone",
  targets: Task[],
  effect: LocalEffect,
  locale: Locale,
): string {
  if (action === "complete") return msg(locale, "srv.completed", { count: targets.length });
  if (action === "delete") return msg(locale, "srv.deleted", { count: targets.length });
  const date =
    effect.kind === "postpone" ? effect.dueLocal.slice(0, 10) : "";
  return msg(locale, "srv.postponed", { count: targets.length, date });
}

/** Convert a create effect's drafts into store-ready task fields. */
export function draftToTaskInput(draft: TaskDraft, timeZone: string) {
  return {
    title: draft.title,
    notes: draft.notes ?? null,
    dueAt: draft.dueLocal ? localToUtcIso(draft.dueLocal, timeZone) : null,
    dueHasTime: draft.dueHasTime ?? true,
    priority: draft.priority,
    category: draft.category,
    done: false,
    source: "chat" as const,
    parentId: null,
    recurrence: null,
    seriesId: null,
    tagIds: [] as string[],
  };
}

/** The postpone effect's new due instant for one task. */
export function postponedDueIso(effect: Extract<LocalEffect, { kind: "postpone" }>, timeZone: string): string {
  return localToUtcIso(effect.dueLocal, timeZone);
}

/** Follow-up reply text after a confirmed pending effect is applied. */
export function describeEffect(effect: LocalEffect, locale: Locale): string {
  switch (effect.kind) {
    case "complete":
      return msg(locale, "srv.completed", { count: effect.taskIds.length });
    case "delete":
      return msg(locale, "srv.deleted", { count: effect.taskIds.length });
    case "postpone":
      return msg(locale, "srv.postponed", {
        count: effect.taskIds.length,
        date: effect.dueLocal.slice(0, 10),
      });
    case "create":
      return msg(locale, "srv.addedMany", {
        count: effect.drafts.length,
        titles: effect.drafts.map((d) => d.title).join(", "),
      });
    case "undo":
      return msg(locale, "srv.undone");
  }
}
