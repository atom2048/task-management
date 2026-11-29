// task-management client: local-first chat + task manager.
//
// IndexedDB (store.ts) is the source of truth: the app opens instantly
// and works fully offline and logged out. Signing in merges local data
// into the account and keeps devices in sync. Chat uses the server AI
// when signed in, and the deterministic local extractor when not.

import {
  LOCALES,
  LOCALE_NAMES,
  applyI18n,
  getLocale,
  initLocale,
  setLocale,
  t,
  type Locale,
} from "./i18n";
import { msg } from "../shared/catalog";
import { CATEGORIES, type Category, type Priority, type PublicUser, type Tag, type Task } from "../shared/types";
import { localToUtcIso, utcIsoToLocal } from "../shared/datetime";
import type { RecurrenceRule } from "../shared/recurrence";
import {
  describeEffect,
  draftToTaskInput,
  planLocalChat,
  postponedDueIso,
  type LocalEffect,
} from "./localchat";
import { assembleVisible } from "./taskview";
import * as store from "./store";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

// --------------------------------------------------------------------- API

class OfflineError extends Error {}
class ApiError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  timeoutMs?: number,
): Promise<T> {
  let res: Response;
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? window.setTimeout(() => ctl.abort(), timeoutMs) : 0;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      signal: ctl?.signal,
    });
  } catch {
    // Network failure OR our own timeout abort: both surface as
    // OfflineError so callers fall back instead of hanging (F5).
    throw new OfflineError("network");
  } finally {
    if (timer) window.clearTimeout(timer);
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, data.error ?? `http_${res.status}`);
  }
  return (await res.json()) as T;
}

// ------------------------------------------------------------------- state

let user: PublicUser | null = null;
let tasks: Task[] = [];
let tags: Tag[] = [];
let filter: "all" | "today" | "upcoming" | "overdue" | "done" = "all";
let tagFilter: string | null = null;
let searchQuery = "";
let editingId: string | null = null;
let editingTagIds: string[] = [];
let booted = false;

// ----------------------------------------------------------------- helpers

function esc(s: string): string {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

function vibrate(): void {
  try {
    navigator.vibrate?.(10);
  } catch {
    /* unsupported */
  }
}

let toastTimer = 0;
function toast(text: string, actionLabel?: string, action?: () => void): void {
  const el = $("#toast");
  el.innerHTML = "";
  const span = document.createElement("span");
  span.textContent = text;
  el.appendChild(span);
  if (actionLabel && action) {
    const btn = document.createElement("button");
    btn.className = "toast-action";
    btn.textContent = actionLabel;
    btn.addEventListener("click", () => {
      el.hidden = true;
      action();
    });
    el.appendChild(btn);
  }
  el.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 5000);
}

function localDateOf(iso: string): string {
  return utcIsoToLocal(iso, tz).slice(0, 10);
}

function todayLocal(): string {
  return utcIsoToLocal(new Date().toISOString(), tz).slice(0, 10);
}

function dueLabel(task: Task): { text: string; cls: string } | null {
  if (!task.dueAt) return null;
  const dueDay = localDateOf(task.dueAt);
  const today = todayLocal();
  const time = task.dueHasTime
    ? new Intl.DateTimeFormat(getLocale(), {
        hour: "numeric",
        minute: "2-digit",
        timeZone: tz,
      }).format(new Date(task.dueAt))
    : null;
  const dateFmt = new Intl.DateTimeFormat(getLocale(), {
    month: "short",
    day: "numeric",
    weekday: "short",
    timeZone: tz,
  });
  if (!task.done && task.dueAt < new Date().toISOString()) {
    return {
      text: time ? `${t("task.overdue")} · ${time}` : t("task.overdue"),
      cls: "due-overdue",
    };
  }
  if (dueDay === today) {
    return { text: time ? `${t("task.today")} · ${time}` : t("task.today"), cls: "due-soon" };
  }
  const tomorrow = utcIsoToLocal(
    new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    tz,
  ).slice(0, 10);
  if (dueDay === tomorrow) {
    return { text: time ? `${t("task.tomorrow")} · ${time}` : t("task.tomorrow"), cls: "" };
  }
  const date = dateFmt.format(new Date(task.dueAt));
  return { text: time ? `${date} · ${time}` : date, cls: "" };
}

let pendingOps = 0;
let syncStuck = false;

function updateBanners(): void {
  // F4: the banner is in-flow (never overlays the header) and its
  // visibility is the store's predicate — offline, or a signed-in
  // sync backlog that failed to drain. It hides on the online event
  // and as soon as a sync drains the queue.
  const offline = $("#offline-banner");
  offline.hidden = !store.bannerVisible(
    navigator.onLine,
    store.isSignedIn(),
    pendingOps,
    syncStuck,
  );
  $("#local-banner").hidden = store.isSignedIn();
}

// -------------------------------------------------------------------- chat

interface ChatResponse {
  tasks: Task[];
  reply: string;
  replyKey: string | null;
  replyParams: Record<string, string | number> | null;
  engine: "ai" | "fallback";
  pending?: { id: string; text: string } | null;
  notice?: string | null;
}

interface BubblePending {
  text: string;
  onConfirm: (ok: boolean) => void;
}

function addBubble(
  role: "user" | "assistant",
  content: string,
  chips: string[] = [],
  pending?: BubblePending | null,
): void {
  const list = $("#chat-list");
  $("#chat-empty").style.display = "none";
  const div = document.createElement("div");
  div.className = `bubble ${role}`;
  const body = document.createElement("div");
  body.textContent = content;
  div.appendChild(body);
  if (chips.length > 0) {
    const wrap = document.createElement("div");
    wrap.className = "task-chips";
    for (const c of chips) {
      const chip = document.createElement("span");
      chip.className = "task-chip";
      chip.textContent = c;
      wrap.appendChild(chip);
    }
    div.appendChild(wrap);
  }
  if (pending) {
    const row = document.createElement("div");
    row.className = "confirm-row";
    const yes = document.createElement("button");
    yes.className = "primary-btn small";
    yes.textContent = t("chat.confirm");
    yes.addEventListener("click", () => {
      row.remove();
      pending.onConfirm(true);
    });
    const no = document.createElement("button");
    no.className = "ghost-btn small";
    no.textContent = t("task.cancel");
    no.addEventListener("click", () => {
      row.remove();
      pending.onConfirm(false);
    });
    row.appendChild(yes);
    row.appendChild(no);
    div.appendChild(row);
  }
  list.appendChild(div);
  list.scrollTop = list.scrollHeight;
}

async function confirmPending(id: string, ok: boolean): Promise<void> {
  try {
    const res = await api<ChatResponse>("POST", "/api/chat/confirm", { id, ok });
    const text = renderReply(res);
    addBubble("assistant", text, res.tasks.map((x) => x.title));
    await store.saveChatMessage("assistant", text);
    if (res.tasks.length > 0) await store.ingestServerTasks(res.tasks);
    void store.syncNow();
  } catch {
    addBubble("assistant", t("common.error"));
  }
}

function renderReply(res: ChatResponse): string {
  let text = res.reply;
  if (res.replyKey) {
    text = msg(getLocale(), res.replyKey, res.replyParams ?? {});
  }
  if (res.notice === "ai_cap") text += `\n${t("chat.aiCapNotice")}`;
  if (res.engine === "fallback" && !res.replyKey) {
    text += `\n${t("chat.aiUnavailable")}`;
  }
  return text;
}

async function loadChat(): Promise<void> {
  if (!store.isSignedIn()) return;
  const { messages } = await api<{
    messages: Array<{
      role: "user" | "assistant";
      content: string;
      i18nKey: string | null;
      i18nParams: Record<string, string | number> | null;
    }>;
  }>("GET", "/api/chat");
  if (messages.length === 0) {
    // Server has no history (yet): keep the locally persisted log on
    // screen instead of wiping it (F5).
    return;
  }
  $("#chat-list").innerHTML = "";
  for (const m of messages) {
    const text = m.i18nKey
      ? msg(getLocale(), m.i18nKey, m.i18nParams ?? {})
      : m.content;
    addBubble(m.role, text);
  }
}

/** Apply local-chat effects through the store. Returns the undo result. */
async function applyLocalEffects(effects: LocalEffect[]): Promise<boolean> {
  let undone = false;
  for (const effect of effects) {
    switch (effect.kind) {
      case "create":
        for (const draft of effect.drafts) {
          await store.createTaskLocal(draftToTaskInput(draft, tz));
        }
        break;
      case "complete":
        for (const id of effect.taskIds) await store.updateTaskLocal(id, { done: true });
        break;
      case "delete":
        for (const id of effect.taskIds) await store.deleteTaskLocal(id);
        break;
      case "postpone":
        for (const id of effect.taskIds) {
          await store.updateTaskLocal(id, {
            dueAt: postponedDueIso(effect, tz),
            dueHasTime: effect.dueHasTime,
          });
        }
        break;
      case "undo":
        undone = await store.undoLocal();
        break;
    }
  }
  return undone;
}

/**
 * The local chat engine: used in logged-out mode, and as the
 * guaranteed-reply fallback when the server chat is unreachable or
 * times out (F5/F6). Handles intents, duplicates and confirmations
 * with the same rules as the server.
 */
async function runLocalChat(message: string, note?: string): Promise<void> {
  const tasksNow = await store.allTasks();
  const res = planLocalChat(message, tasksNow, getLocale(), tz, new Date());
  const undone = await applyLocalEffects(res.effects);
  let text = res.text;
  if (res.undo) {
    text = msg(getLocale(), undone ? "srv.undone" : "srv.nothingToUndo");
  }
  if (note) text = text ? `${text}\n${note}` : note;
  const pending: BubblePending | null = res.pending
    ? {
        text: res.pending.text,
        onConfirm: (ok) => {
          void (async () => {
            if (!ok) {
              const cancelled = msg(getLocale(), "srv.actionCancelled");
              addBubble("assistant", cancelled);
              await store.saveChatMessage("assistant", cancelled);
              return;
            }
            const effect = res.pending?.effect;
            if (!effect) return;
            await applyLocalEffects([effect]);
            const doneText = describeEffect(effect, getLocale());
            addBubble("assistant", doneText);
            await store.saveChatMessage("assistant", doneText);
          })();
        },
      }
    : null;
  addBubble("assistant", text, res.chips, pending);
  await store.saveChatMessage("assistant", text);
}

async function sendChat(message: string): Promise<void> {
  // F5: persist the user's message BEFORE any async processing, so a
  // hung first send or a reload can never lose it.
  await store.saveChatMessage("user", message);
  addBubble("user", message);
  if (!store.isSignedIn()) {
    await runLocalChat(message);
    return;
  }
  const thinking = document.createElement("div");
  thinking.className = "bubble assistant thinking";
  thinking.textContent = t("chat.thinking");
  $("#chat-list").appendChild(thinking);
  $("#chat-list").scrollTop = $("#chat-list").scrollHeight;
  try {
    // 30s cap: a cold-start hang must degrade to the local engine,
    // never spin for minutes (F5).
    const res = await api<ChatResponse>(
      "POST",
      "/api/chat",
      { message, timezone: tz, locale: getLocale() },
      30_000,
    );
    thinking.remove();
    const text = renderReply(res);
    addBubble(
      "assistant",
      text,
      res.tasks.map((x) => x.title),
      res.pending
        ? {
            text: res.pending.text,
            onConfirm: (ok) => void confirmPending(res.pending?.id as string, ok),
          }
        : null,
    );
    await store.saveChatMessage("assistant", text);
    if (res.tasks.length > 0) await store.ingestServerTasks(res.tasks);
    void store.syncNow();
  } catch (e) {
    thinking.remove();
    if (e instanceof ApiError && e.status === 429) {
      const text = t("error.rateLimited");
      addBubble("assistant", text);
      await store.saveChatMessage("assistant", text);
    } else if (e instanceof OfflineError) {
      // Offline or timed out: the local engine answers instead, so a
      // reply is always rendered and the work is stored locally.
      await runLocalChat(message, t("chat.aiUnavailable"));
    } else {
      const text = t("common.error");
      addBubble("assistant", text);
      await store.saveChatMessage("assistant", text);
    }
  }
}

// ------------------------------------------------------------------- tasks

async function refreshFromStore(): Promise<void> {
  tasks = await store.allTasks();
  tags = await store.allTags();
  renderTasks();
  renderTagChips();
}

function childrenOf(id: string): Task[] {
  return tasks.filter((x) => x.parentId === id);
}

function viewCriteria() {
  return {
    filter,
    tagFilter,
    searchQuery,
    todayLocal: todayLocal(),
    nowIso: new Date().toISOString(),
    localDateOf,
  };
}

function sortTasks(list: Task[]): Task[] {
  return [...list].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.dueAt === null && b.dueAt !== null) return 1;
    if (a.dueAt !== null && b.dueAt === null) return -1;
    if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
    return a.createdAt > b.createdAt ? -1 : 1;
  });
}

function tagName(id: string): string {
  return tags.find((x) => x.id === id)?.name ?? "";
}

function taskCard(task: Task, depth = 0): HTMLElement {
  const card = document.createElement("div");
  card.className = `task-card${task.done ? " done" : ""}${depth > 0 ? " subtask" : ""}`;
  card.setAttribute("role", "button");
  card.setAttribute("tabindex", "0");
  const due = dueLabel(task);
  const pills: string[] = [];
  if (due) pills.push(`<span class="meta-pill ${due.cls}">${esc(due.text)}</span>`);
  if (task.priority !== "none") {
    pills.push(
      `<span class="meta-pill ${task.priority === "high" ? "prio-high" : ""}">${esc(t(`priority.${task.priority}`))}</span>`,
    );
  }
  pills.push(`<span class="meta-pill">${esc(t(`category.${task.category}`))}</span>`);
  if (task.recurrence) {
    pills.push(`<span class="meta-pill">↻ ${esc(t(`recurrence.${task.recurrence.freq}`))}</span>`);
  }
  for (const id of task.tagIds) {
    const name = tagName(id);
    if (name) pills.push(`<span class="meta-pill tag-pill">#${esc(name)}</span>`);
  }
  const kids = childrenOf(task.id);
  if (depth === 0 && kids.length > 0) {
    const doneKids = kids.filter((k) => k.done).length;
    pills.push(
      `<span class="meta-pill">${esc(t("task.subtaskProgress", { done: doneKids, total: kids.length }))}</span>`,
    );
  }
  card.innerHTML = `
    <span class="check ${task.done ? "on" : ""}" role="checkbox" aria-checked="${task.done}" aria-label="${esc(t("task.markDone"))}">${task.done ? "✓" : ""}</span>
    <span class="task-main">
      <span class="task-title">${esc(task.title)}</span>
      <span class="task-meta">${pills.join("")}</span>
    </span>
    <span class="swipe-hint swipe-left" aria-hidden="true">✓</span>
    <span class="swipe-hint swipe-right" aria-hidden="true">🗑</span>`;
  const check = card.querySelector(".check") as HTMLElement;
  check.addEventListener("click", (ev) => {
    ev.stopPropagation();
    vibrate();
    void toggleDone(task);
  });
  card.addEventListener("click", () => openSheet(task));
  card.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") openSheet(task);
  });
  attachSwipe(card, task);
  return card;
}

/** Swipe right = complete toggle, swipe left = delete (with Undo toast). */
function attachSwipe(card: HTMLElement, task: Task): void {
  let startX = 0;
  let dx = 0;
  let dragging = false;
  card.addEventListener("pointerdown", (ev) => {
    startX = ev.clientX;
    dx = 0;
    dragging = true;
  });
  card.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    dx = ev.clientX - startX;
    if (Math.abs(dx) > 8) {
      card.style.transform = `translateX(${dx}px)`;
      card.classList.toggle("swiping-right", dx > 0);
      card.classList.toggle("swiping-left", dx < 0);
    }
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    card.style.transform = "";
    card.classList.remove("swiping-right", "swiping-left");
    if (dx > 90) {
      vibrate();
      void toggleDone(task);
    } else if (dx < -90) {
      vibrate();
      void deleteWithUndo(task);
    }
    dx = 0;
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
}

function renderTasks(): void {
  const list = $("#task-list");
  list.innerHTML = "";
  // F7: one assembly rule for parents and subtasks alike — a
  // subtask renders only under its parent and only when it passes
  // the active filters itself (see taskview.ts).
  const groups = assembleVisible(tasks, viewCriteria());
  const parents = sortTasks(groups.map((g) => g.task));
  $("#task-empty").hidden = groups.length > 0;
  $("#task-empty").textContent = t(searchQuery ? "tasks.emptySearch" : "tasks.empty");
  for (const parent of parents) {
    list.appendChild(taskCard(parent));
    const kids = groups.find((g) => g.task.id === parent.id)?.children ?? [];
    for (const kid of sortTasks(kids)) {
      list.appendChild(taskCard(kid, 1));
    }
  }
}

async function toggleDone(task: Task): Promise<void> {
  await store.updateTaskLocal(task.id, { done: !task.done });
}

async function deleteWithUndo(task: Task): Promise<void> {
  await store.deleteTaskLocal(task.id);
  toast(t("tasks.deleted"), t("common.undo"), () => {
    void store.undoLocal();
  });
}

async function doUndo(): Promise<void> {
  if (store.isSignedIn()) {
    try {
      const res = await api<{ undone: { kind: string; count: number } | null; tasks?: Task[] }>(
        "POST",
        "/api/undo",
        {},
      );
      if (res.undone) {
        toast(t("chat.undone"));
        await store.syncNow();
        return;
      }
    } catch {
      /* fall through to local undo */
    }
  }
  const ok = await store.undoLocal();
  toast(ok ? t("chat.undone") : t("srv.nothingToUndo"));
}

function renderFilters(): void {
  const wrap = $("#filter-chips");
  wrap.innerHTML = "";
  const defs: Array<{ id: typeof filter; key: string }> = [
    { id: "all", key: "filter.all" },
    { id: "today", key: "filter.today" },
    { id: "upcoming", key: "filter.upcoming" },
    { id: "overdue", key: "filter.overdue" },
    { id: "done", key: "filter.done" },
  ];
  for (const d of defs) {
    const b = document.createElement("button");
    b.className = `chip${filter === d.id ? " active" : ""}`;
    b.textContent = t(d.key);
    b.setAttribute("role", "tab");
    b.addEventListener("click", () => {
      filter = d.id;
      renderFilters();
      renderTasks();
    });
    wrap.appendChild(b);
  }
}

function renderTagChips(): void {
  const wrap = $("#tag-chips");
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const tag of tags) {
    const b = document.createElement("button");
    b.className = `chip${tagFilter === tag.id ? " active" : ""}`;
    b.textContent = `#${tag.name}`;
    b.addEventListener("click", () => {
      tagFilter = tagFilter === tag.id ? null : tag.id;
      renderTagChips();
      renderTasks();
    });
    wrap.appendChild(b);
  }
}

// ------------------------------------------------------------------- sheet

function fillCategoryOptions(selected: Category): void {
  const sel = $("#f-category") as HTMLSelectElement;
  sel.innerHTML = "";
  for (const c of CATEGORIES) {
    const opt = document.createElement("option");
    opt.value = c;
    opt.textContent = t(`category.${c}`);
    sel.appendChild(opt);
  }
  sel.value = selected;
}

function fillPriorityLabels(): void {
  const sel = $("#f-priority") as HTMLSelectElement;
  for (const opt of Array.from(sel.options)) {
    opt.textContent = t(`priority.${opt.value}`);
  }
}

function fillParentOptions(selected: string | null, selfId: string | null): void {
  const sel = $("#f-parent") as HTMLSelectElement;
  sel.innerHTML = "";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = t("task.parentNone");
  sel.appendChild(none);
  for (const task of tasks) {
    if (task.parentId || task.id === selfId) continue;
    const opt = document.createElement("option");
    opt.value = task.id;
    opt.textContent = task.title;
    sel.appendChild(opt);
  }
  sel.value = selected ?? "";
}

function reminderChoice(task: Task | null): string {
  if (!task?.remindAt || !task.dueAt) return "";
  const delta = new Date(task.dueAt).getTime() - new Date(task.remindAt).getTime();
  if (delta === 0) return "at";
  if (delta === 3600_000) return "1h";
  if (delta === 24 * 3600_000) return "1d";
  return "at";
}

function renderEditingTagChips(): void {
  const wrap = $("#f-tag-chips");
  wrap.innerHTML = "";
  for (const id of editingTagIds) {
    const name = tagName(id);
    if (!name) continue;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip active";
    chip.textContent = `#${name} ×`;
    chip.addEventListener("click", () => {
      editingTagIds = editingTagIds.filter((x) => x !== id);
      renderEditingTagChips();
    });
    wrap.appendChild(chip);
  }
}

function openSheet(task: Task | null, presetParent: string | null = null): void {
  editingId = task?.id ?? null;
  editingTagIds = task ? [...task.tagIds] : [];
  $("#sheet-title").textContent = t(task ? "task.editTitle" : "task.new");
  ($("#f-title") as HTMLInputElement).value = task?.title ?? "";
  ($("#f-due") as HTMLInputElement).value = task?.dueAt ? utcIsoToLocal(task.dueAt, tz) : "";
  ($("#f-priority") as HTMLSelectElement).value = task?.priority ?? "none";
  ($("#f-notes") as HTMLTextAreaElement).value = task?.notes ?? "";
  ($("#f-recurrence") as HTMLSelectElement).value = task?.recurrence?.freq ?? "";
  ($("#f-reminder") as HTMLSelectElement).value = reminderChoice(task);
  ($("#f-tags") as HTMLInputElement).value = "";
  fillCategoryOptions(task?.category ?? "other");
  fillPriorityLabels();
  fillParentOptions(task?.parentId ?? presetParent, task?.id ?? null);
  renderEditingTagChips();
  ($("#f-delete") as HTMLButtonElement).style.display = task ? "" : "none";
  const sub = $("#subtask-section");
  if (task) {
    sub.hidden = false;
    const kids = childrenOf(task.id);
    $("#subtask-progress").textContent =
      kids.length > 0
        ? t("task.subtaskProgress", { done: kids.filter((k) => k.done).length, total: kids.length })
        : "";
    const list = $("#subtask-list");
    list.innerHTML = "";
    for (const kid of kids) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "subtask-row";
      row.textContent = `${kid.done ? "✓ " : ""}${kid.title}`;
      row.addEventListener("click", () => openSheet(kid));
      list.appendChild(row);
    }
    ($("#add-subtask") as HTMLButtonElement).onclick = () => openSheet(null, task.id);
  } else {
    sub.hidden = true;
  }
  $("#sheet-backdrop").hidden = false;
  $("#task-sheet").hidden = false;
  ($("#f-title") as HTMLInputElement).focus();
}

function closeSheet(): void {
  $("#sheet-backdrop").hidden = true;
  $("#task-sheet").hidden = true;
  editingId = null;
}

async function resolveTagIdsFromInput(): Promise<string[]> {
  const raw = ($("#f-tags") as HTMLInputElement).value.trim();
  const ids = [...editingTagIds];
  if (raw) {
    for (const name of raw.split(/[,\s]+/).map((s) => s.replace(/^#/, "").trim()).filter(Boolean)) {
      let tag = tags.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!tag) tag = await store.createTagLocal(name.slice(0, 50));
      if (!ids.includes(tag.id)) ids.push(tag.id);
    }
  }
  return ids;
}

async function submitSheet(ev: Event): Promise<void> {
  ev.preventDefault();
  const dueRaw = ($("#f-due") as HTMLInputElement).value;
  const title = ($("#f-title") as HTMLInputElement).value.trim();
  if (!title) return;
  const dueAt = dueRaw ? localToUtcIso(dueRaw, tz) : null;
  const recFreq = ($("#f-recurrence") as HTMLSelectElement).value;
  const recurrence: RecurrenceRule | null = recFreq
    ? { freq: recFreq as RecurrenceRule["freq"], interval: 1 }
    : null;
  const remChoice = ($("#f-reminder") as HTMLSelectElement).value;
  let remindAt: string | null = null;
  if (dueAt && remChoice) {
    const delta = remChoice === "at" ? 0 : remChoice === "1h" ? 3600_000 : 24 * 3600_000;
    remindAt = new Date(new Date(dueAt).getTime() - delta).toISOString();
  }
  const tagIds = await resolveTagIdsFromInput();
  const parentSel = ($("#f-parent") as HTMLSelectElement).value;
  const fields = {
    title,
    dueAt,
    dueHasTime: dueRaw ? dueRaw.length > 10 : true,
    priority: ($("#f-priority") as HTMLSelectElement).value as Priority,
    category: ($("#f-category") as HTMLSelectElement).value as Category,
    notes: ($("#f-notes") as HTMLTextAreaElement).value.trim() || null,
    recurrence,
    remindAt,
    tagIds,
    parentId: parentSel || null,
  };
  if (editingId) {
    await store.updateTaskLocal(editingId, fields);
  } else {
    await store.createTaskLocal({ ...fields, done: false, source: "manual", seriesId: null });
  }
  closeSheet();
}

// -------------------------------------------------------------------- views

function switchView(which: "chat" | "tasks" | "settings"): void {
  $("#chat-view").hidden = which !== "chat";
  $("#tasks-view").hidden = which !== "tasks";
  $("#settings-view").hidden = which !== "settings";
  $("#nav-chat").classList.toggle("active", which === "chat");
  $("#nav-tasks").classList.toggle("active", which === "tasks");
  $("#nav-settings").classList.toggle("active", which === "settings");
  if (which === "tasks") void refreshFromStore();
  if (which === "settings") renderSettings();
}

function fillLangSelect(sel: HTMLSelectElement): void {
  sel.innerHTML = "";
  for (const loc of LOCALES) {
    const opt = document.createElement("option");
    opt.value = loc;
    opt.textContent = LOCALE_NAMES[loc];
    sel.appendChild(opt);
  }
  sel.value = getLocale();
}

async function changeLocale(loc: Locale): Promise<void> {
  setLocale(loc);
  applyI18n();
  for (const sel of document.querySelectorAll<HTMLSelectElement>(".lang-select")) {
    sel.value = loc;
  }
  document.title = `${t("app.name")} — AI Task Manager`;
  renderFilters();
  void refreshFromStore();
  renderSettings();
  if (user) {
    await api("PATCH", "/api/me", { locale: loc }).catch(() => undefined);
  }
  if (store.isSignedIn()) void loadChat().catch(() => undefined);
}

// ------------------------------------------------------------------ settings

type Theme = "system" | "light" | "dark";

function applyTheme(theme: Theme): void {
  if (theme === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", theme);
  }
  try {
    localStorage.setItem("tm.theme", theme);
  } catch {
    /* ignore */
  }
  ($("#theme-select") as HTMLSelectElement).value = theme;
}

function currentTheme(): Theme {
  try {
    const v = localStorage.getItem("tm.theme");
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function renderSettings(): Promise<void> {
  const status = $("#account-status");
  if (user) {
    status.textContent = t("settings.signedInAs", { email: user.email });
    $("#settings-signin").hidden = true;
    ($("#delete-account-btn") as HTMLButtonElement).hidden = false;
  } else {
    status.textContent = t("settings.localAccount");
    $("#settings-signin").hidden = false;
    ($("#delete-account-btn") as HTMLButtonElement).hidden = true;
  }
  const pushStatus = $("#push-status");
  const pushBtn = $("#push-enable") as HTMLButtonElement;
  if (!("Notification" in window) || !("PushManager" in window)) {
    pushStatus.textContent = t("settings.notificationsUnsupported");
    pushBtn.disabled = true;
    return;
  }
  if (Notification.permission === "denied") {
    pushStatus.textContent = t("settings.notificationsDenied");
    pushBtn.disabled = true;
    return;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      pushStatus.textContent = t("settings.notificationsOn");
      pushBtn.disabled = true;
    } else {
      pushStatus.textContent = "";
      pushBtn.disabled = false;
    }
  } catch {
    pushStatus.textContent = "";
  }
}

async function enablePush(): Promise<void> {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      void renderSettings();
      return;
    }
    const { publicKey } = await api<{ publicKey: string }>("GET", "/api/push/key");
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
    });
    await api("POST", "/api/push/subscribe", sub.toJSON());
    toast(t("settings.notificationsOn"));
  } catch {
    toast(t("common.error"));
  }
  void renderSettings();
}

async function exportData(): Promise<void> {
  if (store.isSignedIn()) {
    try {
      const data = await api<unknown>("GET", "/api/export");
      downloadJson(data, "yunedia-tasks-export.json");
      return;
    } catch {
      toast(t("common.error"));
      return;
    }
  }
  downloadJson({ tasks: await store.allTasks(), tags: await store.allTags() }, "yunedia-tasks-export.json");
}

function downloadJson(data: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function deleteAccount(): Promise<void> {
  if (!window.confirm(t("settings.deleteAccountConfirm"))) return;
  try {
    await api("DELETE", "/api/me", { confirm: true });
  } catch {
    toast(t("common.error"));
    return;
  }
  await store.clearAllLocal();
  await api("POST", "/auth/signout").catch(() => undefined);
  toast(t("settings.deleteAccountDone"));
  location.reload();
}

// --------------------------------------------------------------------- boot

async function boot(): Promise<void> {
  initLocale();
  applyI18n();
  applyTheme(currentTheme());
  const appLang = $("#app-lang") as HTMLSelectElement;
  const settingsLang = $("#settings-lang") as HTMLSelectElement;
  fillLangSelect(appLang);
  fillLangSelect(settingsLang);
  const onLang = (e: Event) => {
    const v = (e.target as HTMLSelectElement).value;
    if (LOCALES.includes(v as Locale)) void changeLocale(v as Locale);
  };
  appLang.addEventListener("change", onLang);
  settingsLang.addEventListener("change", onLang);

  // F5: render the persisted chat log immediately — the conversation
  // survives reloads in local mode too. Signed-in mode replaces this
  // with the server history when it loads (loadChat).
  const savedChat = await store.loadChatMessages().catch(() => []);
  for (const m of savedChat) addBubble(m.role, m.content);

  store.configureStore({
    onChange: () => {
      if (booted) void refreshFromStore();
    },
    onSyncState: (pending, stuck) => {
      pendingOps = pending;
      syncStuck = stuck;
      updateBanners();
    },
  });
  await store.purgeOldTombstones();
  await refreshFromStore();
  $("#task-skeleton").hidden = true;

  $("#nav-chat").addEventListener("click", () => switchView("chat"));
  $("#nav-tasks").addEventListener("click", () => switchView("tasks"));
  $("#nav-settings").addEventListener("click", () => switchView("settings"));
  $("#signout-btn").addEventListener("click", async () => {
    await api("POST", "/auth/signout").catch(() => undefined);
    location.reload();
  });
  $("#theme-btn").addEventListener("click", () => {
    const cur = currentTheme();
    const effective =
      cur === "system"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light"
        : cur;
    applyTheme(effective === "dark" ? "light" : "dark");
  });
  ($("#theme-select") as HTMLSelectElement).addEventListener("change", (e) => {
    applyTheme((e.target as HTMLSelectElement).value as Theme);
  });

  const input = $("#chat-input") as HTMLTextAreaElement;
  const sendBtn = $("#chat-send") as HTMLButtonElement;
  const autoGrow = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
    sendBtn.disabled = input.value.trim().length === 0;
  };
  input.addEventListener("input", autoGrow);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      ($("#chat-form") as HTMLFormElement).requestSubmit();
    }
  });
  sendBtn.disabled = true;
  $("#chat-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const message = input.value.trim();
    if (!message) return;
    input.value = "";
    autoGrow();
    void sendChat(message);
  });

  ($("#task-search") as HTMLInputElement).addEventListener("input", (ev) => {
    searchQuery = (ev.target as HTMLInputElement).value.trim();
    renderTasks();
  });
  $("#task-add").addEventListener("click", () => openSheet(null));
  $("#undo-btn").addEventListener("click", () => void doUndo());
  $("#sheet-backdrop").addEventListener("click", closeSheet);
  $("#f-cancel").addEventListener("click", closeSheet);
  $("#task-form").addEventListener("submit", (ev) => void submitSheet(ev));
  $("#f-delete").addEventListener("click", async () => {
    if (!editingId) return;
    const task = tasks.find((x) => x.id === editingId);
    closeSheet();
    if (task) await deleteWithUndo(task);
  });
  $("#f-tags").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void resolveTagIdsFromInput().then((ids) => {
        editingTagIds = ids;
        ($("#f-tags") as HTMLInputElement).value = "";
        renderEditingTagChips();
        void refreshFromStore();
      });
    }
  });
  $("#push-enable").addEventListener("click", () => void enablePush());
  $("#export-btn").addEventListener("click", () => void exportData());
  $("#delete-account-btn").addEventListener("click", () => void deleteAccount());

  window.addEventListener("online", () => {
    updateBanners();
    void store.syncNow();
  });
  window.addEventListener("offline", () => updateBanners());

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }

  // Determine auth state; the app is fully usable either way.
  try {
    const { user: me } = await api<{ user: PublicUser }>("GET", "/api/me");
    user = me;
    store.setSignedIn(true);
    ($("#signin-link") as HTMLElement).hidden = true;
    ($("#signout-btn") as HTMLElement).hidden = false;
    if (me.locale && LOCALES.includes(me.locale as Locale) && me.locale !== getLocale()) {
      // Server-stored locale wins on a fresh device only when the user
      // has not explicitly chosen one here.
      const savedHere = (() => {
        try {
          return localStorage.getItem("tm.locale");
        } catch {
          return null;
        }
      })();
      if (!savedHere) await changeLocale(me.locale as Locale);
    }
    await store.mergeLocalIntoAccount();
    await loadChat().catch(() => undefined);
  } catch {
    store.setSignedIn(false);
    ($("#signin-link") as HTMLElement).hidden = false;
    ($("#signout-btn") as HTMLElement).hidden = true;
  }
  updateBanners();
  renderFilters();
  booted = true;
  void refreshFromStore();
}

void boot();
