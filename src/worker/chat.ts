// Chat endpoint: conversational task management.
//
// Flow per message: persist the user message → build a plan (Workers
// AI planner, or the deterministic fallback intent parser) → execute
// the plan against the task service → persist + return the assistant
// reply. Destructive or ambiguous operations are NOT executed: they
// are stored as pending actions and run only after the user confirms
// via POST /api/chat/confirm. Every mutation is undo-logged.
//
// Assistant messages are stored as rendered text plus (when the reply
// comes from the catalog) an i18n key + params, so history re-renders
// in the current UI language.

import { msg, normalizeLocale, type Locale } from "../shared/catalog";
import { localToUtcIso, utcIsoToLocal, zonedParts } from "../shared/datetime";
import {
  emptyPlan,
  fallbackIntent,
  fallbackPostponeDue,
  type ChatPlan,
} from "../shared/intent";
import type { ChatMessage, Task } from "../shared/types";
import { extractTasks, planChat } from "./ai";
import {
  insertTask,
  listTasks,
  performUndo,
  softDeleteTask,
  updateTask,
} from "./tasks";
import { resolveTargets, normalizeText } from "./targets";
import {
  bumpCounter,
  dayBucket,
  error,
  getCounter,
  json,
  newId,
  nowIso,
  type Env,
} from "./util";

// Workers AI budget guards (free tier: 10,000 neurons/day; one plan or
// extraction call costs roughly 10 neurons). The per-user cap keeps
// one account from draining the shared budget; the global cap is the
// anomaly cutoff — when either trips, chat degrades to the
// deterministic fallback extractor and the client shows a notice.
export const AI_USER_DAILY_CAP = 200;
export const AI_GLOBAL_DAILY_CAP = 800;

interface UserRow {
  id: string;
  locale: string;
}

interface ChatRow {
  id: string;
  user_id: string;
  role: "user" | "assistant";
  content: string;
  i18n_key: string | null;
  i18n_params: string | null;
  created_at: string;
}

export interface AssistantReply {
  text: string;
  key: string | null;
  params: Record<string, string | number> | null;
  engine: "ai" | "fallback";
  tasks: Task[];
  pending: { id: string; text: string } | null;
}

function replyFromKey(
  locale: Locale,
  key: string,
  params: Record<string, string | number>,
  engine: "ai" | "fallback",
  tasks: Task[] = [],
): AssistantReply {
  return { text: msg(locale, key, params), key, params, engine, tasks, pending: null };
}

export async function storeChatMessage(
  env: Env,
  userId: string,
  role: "user" | "assistant",
  content: string,
  key: string | null,
  params: Record<string, string | number> | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO chat_messages (id, user_id, role, content, i18n_key, i18n_params, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(newId(), userId, role, content, key, params ? JSON.stringify(params) : null, nowIso())
    .run();
}

// ------------------------------------------------------------------ pending

interface PendingPayload {
  op: "delete" | "complete" | "postpone" | "edit";
  taskIds: string[];
  dueLocal?: string | null;
  dueHasTime?: boolean;
  newTitle?: string | null;
  confirmKey: string;
  confirmParams: Record<string, string | number>;
}

async function storePending(
  env: Env,
  userId: string,
  payload: PendingPayload,
): Promise<string> {
  const id = newId();
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO pending_actions (id, user_id, payload, expires_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5)`,
  )
    .bind(id, userId, JSON.stringify(payload), expires, nowIso())
    .run();
  return id;
}

// ----------------------------------------------------------------- executor

interface Ctx {
  env: Env;
  user: UserRow;
  locale: Locale;
  timeZone: string;
  message: string;
  engine: "ai" | "fallback";
  allTasks: Task[];
  summary: Task[];
}

function titlesOf(tasks: Task[]): string {
  return tasks.map((t) => t.title).join(", ");
}

function scopeTasks(ctx: Ctx, plan: ChatPlan): Task[] {
  const now = new Date();
  const todayStr = utcIsoToLocal(now.toISOString(), ctx.timeZone).slice(0, 10);
  switch (plan.scope) {
    case "done":
      return ctx.allTasks.filter((t) => t.done);
    case "overdue":
      return ctx.allTasks.filter(
        (t) => !t.done && t.dueAt !== null && t.dueAt < now.toISOString(),
      );
    case "today":
      return ctx.allTasks.filter(
        (t) =>
          !t.done &&
          t.dueAt !== null &&
          utcIsoToLocal(t.dueAt, ctx.timeZone).slice(0, 10) === todayStr,
      );
    case "all":
      return ctx.allTasks;
    default: {
      const res = resolveTargets(ctx.summary, plan.targetIndexes, plan.targetQuery);
      return res.matches;
    }
  }
}

async function executeCreate(ctx: Ctx, plan: ChatPlan): Promise<AssistantReply> {
  // Server-side dedupe: same normalized title + same due day (or both
  // dateless) among open tasks counts as a duplicate.
  const existing = ctx.allTasks.filter((t) => !t.done);
  const seen = new Set(
    existing.map(
      (t) =>
        `${normalizeText(t.title)}|${t.dueAt ? utcIsoToLocal(t.dueAt, ctx.timeZone).slice(0, 10) : ""}`,
    ),
  );
  const groupId = newId();
  const created: Task[] = [];
  let skipped = 0;
  for (const draft of plan.tasks) {
    const dueAt = draft.dueLocal ? localToUtcIso(draft.dueLocal, ctx.timeZone) : null;
    const key = `${normalizeText(draft.title)}|${draft.dueLocal ? draft.dueLocal.slice(0, 10) : ""}`;
    if (seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);
    created.push(
      await insertTask(
        ctx.env.DB,
        ctx.user.id,
        {
          title: draft.title,
          notes: draft.notes ?? null,
          dueAt,
          dueHasTime: draft.dueHasTime ?? true,
          priority: draft.priority,
          category: draft.category,
          done: false,
          parentId: null,
          recurrence: null,
          seriesId: null,
          tagIds: [],
          remindAt: null,
        },
        "chat",
        { log: true, groupId },
      ),
    );
  }
  if (created.length === 0 && skipped === 0) {
    return replyFromKey(ctx.locale, "srv.noTask", {}, ctx.engine);
  }
  let text: string;
  let key: string | null = null;
  let params: Record<string, string | number> | null = null;
  if (created.length > 0) {
    key = created.length === 1 ? "srv.addedOne" : "srv.addedMany";
    params = { titles: titlesOf(created), count: created.length };
    text = msg(ctx.locale, key, params);
  } else {
    text = "";
  }
  if (skipped > 0) {
    const skipText = msg(ctx.locale, "srv.duplicatesSkipped", { count: skipped });
    text = text ? `${text} ${skipText}` : skipText;
    key = null; // composed reply: history uses the stored snapshot
    params = null;
  }
  return { text, key, params, engine: ctx.engine, tasks: created, pending: null };
}

async function executePlan(ctx: Ctx, plan: ChatPlan): Promise<AssistantReply> {
  const { env, user, locale } = ctx;
  switch (plan.action) {
    case "create":
      return executeCreate(ctx, plan);
    case "undo": {
      const undone = await performUndo(env.DB, user.id);
      return undone
        ? replyFromKey(locale, "srv.undone", {}, ctx.engine)
        : replyFromKey(locale, "srv.nothingToUndo", {}, ctx.engine);
    }
    case "help":
      return replyFromKey(locale, "srv.help", {}, ctx.engine);
    case "none":
      return plan.reply
        ? { text: plan.reply, key: null, params: null, engine: ctx.engine, tasks: [], pending: null }
        : replyFromKey(locale, "srv.help", {}, ctx.engine);
    case "today": {
      const items = scopeTasks(ctx, { ...plan, scope: "today" });
      const overdue = scopeTasks(ctx, { ...plan, scope: "overdue" });
      const all = [...overdue, ...items.filter((t) => !overdue.includes(t))];
      if (all.length === 0) return replyFromKey(locale, "srv.agendaEmpty", {}, ctx.engine, []);
      const text = `${msg(locale, "srv.agendaTitle")} ${titlesOf(all)}`;
      return { text, key: null, params: null, engine: ctx.engine, tasks: all, pending: null };
    }
    case "search": {
      const found = scopeTasks(ctx, plan);
      if (found.length === 0) return replyFromKey(locale, "srv.searchNone", {}, ctx.engine);
      return replyFromKey(
        locale,
        "srv.searchFound",
        { count: found.length, titles: titlesOf(found.slice(0, 10)) },
        ctx.engine,
        found.slice(0, 20),
      );
    }
    case "priority": {
      const weight = { high: 3, medium: 2, low: 1, none: 0 } as const;
      const open = ctx.allTasks
        .filter((t) => !t.done)
        .sort((a, b) => {
          const aOver = a.dueAt !== null && a.dueAt < new Date().toISOString() ? 1 : 0;
          const bOver = b.dueAt !== null && b.dueAt < new Date().toISOString() ? 1 : 0;
          if (aOver !== bOver) return bOver - aOver;
          if (weight[a.priority] !== weight[b.priority]) return weight[b.priority] - weight[a.priority];
          if (a.dueAt === null && b.dueAt !== null) return 1;
          if (a.dueAt !== null && b.dueAt === null) return -1;
          if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
          return 0;
        });
      const top = open.slice(0, 5);
      if (top.length === 0) return replyFromKey(locale, "srv.agendaEmpty", {}, ctx.engine);
      return replyFromKey(
        locale,
        "srv.priorityProposal",
        { titles: top.map((t, i) => `${i + 1}. ${t.title}`).join(", ") },
        ctx.engine,
        top,
      );
    }
    case "bulk_complete": {
      const targets = scopeTasks(ctx, plan).filter((t) => !t.done);
      if (targets.length === 0) return replyFromKey(locale, "srv.notFound", {}, ctx.engine);
      const groupId = newId();
      for (const t of targets) {
        await updateTask(env.DB, user.id, t.id, { done: true }, { log: true, groupId, timeZone: ctx.timeZone });
      }
      return replyFromKey(locale, "srv.completed", { count: targets.length }, ctx.engine, targets);
    }
    case "bulk_delete": {
      const targets = scopeTasks(ctx, plan);
      if (targets.length === 0) return replyFromKey(locale, "srv.notFound", {}, ctx.engine);
      const confirmParams = { count: targets.length, titles: titlesOf(targets.slice(0, 5)) };
      const confirmKey = targets.length <= 5 ? "srv.confirmDelete" : "srv.confirmBulkDelete";
      const id = await storePending(env, user.id, {
        op: "delete",
        taskIds: targets.map((t) => t.id),
        confirmKey,
        confirmParams,
      });
      const text = msg(locale, confirmKey, confirmParams);
      return { text, key: confirmKey, params: confirmParams, engine: ctx.engine, tasks: [], pending: { id, text } };
    }
    case "complete":
    case "delete":
    case "postpone":
    case "edit": {
      const res = resolveTargets(ctx.summary, plan.targetIndexes, plan.targetQuery);
      if (res.matches.length === 0) {
        return replyFromKey(locale, "srv.notFound", {}, ctx.engine);
      }
      const needsConfirm = plan.action === "delete" || res.ambiguous || res.matches.length > 3;
      if (needsConfirm) {
        const confirmKey =
          plan.action === "delete" ? "srv.confirmDelete" : "srv.needClarify";
        const confirmParams = {
          count: res.matches.length,
          titles: titlesOf(res.matches.slice(0, 5)),
        };
        const id = await storePending(env, user.id, {
          op: plan.action,
          taskIds: res.matches.map((t) => t.id),
          dueLocal: plan.dueLocal,
          dueHasTime: plan.dueHasTime,
          newTitle: plan.newTitle,
          confirmKey,
          confirmParams,
        });
        const text = msg(locale, confirmKey, confirmParams);
        return { text, key: confirmKey, params: confirmParams, engine: ctx.engine, tasks: [], pending: { id, text } };
      }
      return applyTargeted(ctx, plan.action, res.matches, plan);
    }
  }
}

async function applyTargeted(
  ctx: Ctx,
  op: "complete" | "delete" | "postpone" | "edit",
  targets: Task[],
  plan: ChatPlan,
): Promise<AssistantReply> {
  const { env, user, locale } = ctx;
  const groupId = newId();
  if (op === "delete") {
    for (const t of targets) {
      await softDeleteTask(env.DB, user.id, t.id, { log: true, groupId });
    }
    return replyFromKey(locale, "srv.deleted", { count: targets.length }, ctx.engine, targets);
  }
  if (op === "complete") {
    const updated: Task[] = [];
    for (const t of targets) {
      const r = await updateTask(env.DB, user.id, t.id, { done: true }, { log: true, groupId, timeZone: ctx.timeZone });
      if (r) updated.push(r.task);
    }
    return replyFromKey(locale, "srv.completed", { count: updated.length }, ctx.engine, updated);
  }
  if (op === "postpone") {
    let due = plan.dueLocal
      ? { dueLocal: plan.dueLocal, dueHasTime: plan.dueHasTime }
      : fallbackPostponeDue(ctx.message, new Date(), ctx.timeZone);
    if (!due) {
      // "Postpone" without a date means tomorrow, keeping the time shape.
      const t0 = targets[0];
      const base = t0?.dueAt
        ? utcIsoToLocal(t0.dueAt, ctx.timeZone)
        : utcIsoToLocal(new Date().toISOString(), ctx.timeZone);
      const [datePart, timePart] = base.split("T") as [string, string];
      const [y, mo, d] = datePart.split("-").map(Number) as [number, number, number];
      const next = new Date(Date.UTC(y, mo - 1, d + 1));
      const pad = (n: number) => String(n).padStart(2, "0");
      due = {
        dueLocal: `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}T${timePart}`,
        dueHasTime: t0?.dueHasTime ?? true,
      };
    }
    const dueAt = localToUtcIso(due.dueLocal, ctx.timeZone);
    const updated: Task[] = [];
    for (const t of targets) {
      const r = await updateTask(
        env.DB,
        user.id,
        t.id,
        { dueAt, dueHasTime: due.dueHasTime },
        { log: true, groupId, timeZone: ctx.timeZone },
      );
      if (r) updated.push(r.task);
    }
    const p = zonedParts(new Date(dueAt), ctx.timeZone);
    const dateLabel = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
    return replyFromKey(
      locale,
      "srv.postponed",
      { count: updated.length, date: dateLabel },
      ctx.engine,
      updated,
    );
  }
  // edit
  const updated: Task[] = [];
  for (const t of targets) {
    const patch: Record<string, unknown> = {};
    if (plan.newTitle) patch.title = plan.newTitle;
    if (plan.newPriority) patch.priority = plan.newPriority;
    if (plan.newCategory) patch.category = plan.newCategory;
    if (Object.keys(patch).length === 0) {
      return replyFromKey(locale, "srv.notFound", {}, ctx.engine);
    }
    const r = await updateTask(
      env.DB,
      user.id,
      t.id,
      patch as Parameters<typeof updateTask>[3],
      { log: true, groupId, timeZone: ctx.timeZone },
    );
    if (r) updated.push(r.task);
  }
  return replyFromKey(locale, "srv.updated", { count: updated.length }, ctx.engine, updated);
}

// ------------------------------------------------------------------ handlers

export async function handleChat(req: Request, env: Env, user: UserRow): Promise<Response> {
  if (req.method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM chat_messages WHERE user_id = ?1 ORDER BY created_at ASC LIMIT 200",
    )
      .bind(user.id)
      .all<ChatRow>();
    const messages: Array<
      ChatMessage & { i18nKey: string | null; i18nParams: Record<string, unknown> | null }
    > = results.map((r) => ({
      id: r.id,
      userId: r.user_id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
      i18nKey: r.i18n_key,
      i18nParams: r.i18n_params ? (JSON.parse(r.i18n_params) as Record<string, unknown>) : null,
    }));
    return json({ messages });
  }
  if (req.method !== "POST") return error(405, "method_not_allowed");
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) return error(400, "message_required");
  if (message.length > 4000) return error(400, "message_too_long");
  const timeZone = typeof body?.timezone === "string" ? body.timezone : "UTC";
  const locale = normalizeLocale(typeof body?.locale === "string" ? body.locale : user.locale);

  await storeChatMessage(env, user.id, "user", message, null, null);

  const allTasks = await listTasks(env.DB, user.id);
  // Summary for the planner + resolver: open tasks first (by due), then
  // recently updated done tasks; capped for prompt size.
  const summary = [...allTasks]
    .sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.dueAt === null && b.dueAt !== null) return 1;
      if (a.dueAt !== null && b.dueAt === null) return -1;
      if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
      return a.updatedAt > b.updatedAt ? -1 : 1;
    })
    .slice(0, 30);
  const summaryText = summary
    .map((t, i) => {
      const due = t.dueAt ? utcIsoToLocal(t.dueAt, timeZone) : "no date";
      return `[${i}] ${t.title} (due: ${due}, ${t.done ? "done" : "open"})`;
    })
    .join("\n");
  const { results: history } = await env.DB.prepare(
    "SELECT role, content FROM chat_messages WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 7",
  )
    .bind(user.id)
    .all<{ role: string; content: string }>();
  const context = history.reverse().slice(0, -1); // exclude the just-stored user message

  let plan: ChatPlan;
  let engine: "ai" | "fallback" = "fallback";
  const day = dayBucket();
  const userAiCount = await getCounter(env.DB, "ai", user.id, day);
  const globalAiCount = await getCounter(env.DB, "ai", "global", day);
  const aiCapped =
    userAiCount >= AI_USER_DAILY_CAP || globalAiCount >= AI_GLOBAL_DAILY_CAP;
  const aiUsable = !aiCapped && Boolean(env.AI) && env.AI_MOCK !== "1";
  if (aiUsable) {
    await bumpCounter(env.DB, "ai", user.id, day);
    await bumpCounter(env.DB, "ai", "global", day);
  }
  const planned = aiUsable
    ? await planChat({
        ai: env.AI,
        mock: false,
        message,
        now: new Date(),
        timeZone,
        locale,
        context,
        taskSummary: summaryText,
      })
    : null;
  if (planned) {
    plan = planned.plan;
    engine = "ai";
  } else {
    plan = fallbackIntent(message, locale);
    if (plan.action === "create") {
      const extracted = await extractTasks({
        ai: undefined,
        mock: true,
        message,
        now: new Date(),
        timeZone,
        locale,
      });
      plan = { ...emptyPlan("create"), tasks: extracted.tasks };
    }
  }

  const ctx: Ctx = {
    env,
    user,
    locale,
    timeZone,
    message,
    engine,
    allTasks,
    summary,
  };
  const reply = await executePlan(ctx, plan);
  await storeChatMessage(env, user.id, "assistant", reply.text, reply.key, reply.params);
  return json({
    tasks: reply.tasks,
    reply: reply.text,
    replyKey: reply.key,
    replyParams: reply.params,
    engine: reply.engine,
    pending: reply.pending,
    notice: aiCapped ? "ai_cap" : null,
  });
}

export async function handleChatConfirm(req: Request, env: Env, user: UserRow): Promise<Response> {
  if (req.method !== "POST") return error(405, "method_not_allowed");
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const id = typeof body?.id === "string" ? body.id : "";
  const ok = body?.ok === true;
  const locale = normalizeLocale(typeof body?.locale === "string" ? body.locale : user.locale);
  const timeZone = typeof body?.timezone === "string" ? body.timezone : "UTC";
  if (!id) return error(400, "id_required");
  const row = await env.DB.prepare(
    "SELECT * FROM pending_actions WHERE id = ?1 AND user_id = ?2",
  )
    .bind(id, user.id)
    .first<{ id: string; payload: string; expires_at: string }>();
  if (!row) return error(404, "pending_not_found");
  await env.DB.prepare("DELETE FROM pending_actions WHERE id = ?1").bind(id).run();
  if (new Date(row.expires_at).getTime() < Date.now()) return error(410, "pending_expired");

  if (!ok) {
    const text = msg(locale, "srv.actionCancelled");
    await storeChatMessage(env, user.id, "assistant", text, "srv.actionCancelled", {});
    return json({ tasks: [], reply: text, replyKey: "srv.actionCancelled", replyParams: {}, engine: "fallback", pending: null });
  }
  const payload = JSON.parse(row.payload) as PendingPayload;
  const allTasks = await listTasks(env.DB, user.id);
  const targets = allTasks.filter((t) => payload.taskIds.includes(t.id));
  const plan: ChatPlan = {
    ...emptyPlan(payload.op === "delete" ? "delete" : payload.op),
    dueLocal: payload.dueLocal ?? null,
    dueHasTime: payload.dueHasTime ?? true,
    newTitle: payload.newTitle ?? null,
  };
  const ctx: Ctx = {
    env,
    user,
    locale,
    timeZone,
    message: "",
    engine: "fallback",
    allTasks,
    summary: allTasks,
  };
  const reply = await applyTargeted(ctx, payload.op, targets, plan);
  await storeChatMessage(env, user.id, "assistant", reply.text, reply.key, reply.params);
  return json({
    tasks: reply.tasks,
    reply: reply.text,
    replyKey: reply.key,
    replyParams: reply.params,
    engine: reply.engine,
    pending: null,
  });
}
