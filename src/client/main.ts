// task-management client: full-screen chat + task list, offline queue, PWA.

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
import { CATEGORIES, type Category, type Priority, type PublicUser, type Task } from "../shared/types";
import { utcIsoToLocal } from "../shared/datetime";

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

// --------------------------------------------------------------------- API

interface QueuedRequest {
  method: string;
  path: string;
  body?: unknown;
  chatMessage?: string;
}

const QUEUE_KEY = "tm.queue.v1";

function loadQueue(): QueuedRequest[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]") as QueuedRequest[];
  } catch {
    return [];
  }
}

function saveQueue(q: QueuedRequest[]): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
  } catch {
    /* ignore */
  }
}

function enqueue(item: QueuedRequest): void {
  const q = loadQueue();
  q.push(item);
  saveQueue(q);
}

class OfflineError extends Error {}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
  } catch {
    throw new OfflineError("network");
  }
  if (res.status === 401) {
    showSignin();
    throw new Error("unauthorized");
  }
  if (!res.ok) throw new Error(`api ${res.status}`);
  return (await res.json()) as T;
}

async function apiMutation(method: string, path: string, body?: unknown): Promise<void> {
  try {
    await api(method, path, body);
  } catch (e) {
    if (e instanceof OfflineError) {
      enqueue({ method, path, body });
      updateOfflineBanner();
      return;
    }
    throw e;
  }
}

// ------------------------------------------------------------------- state

let user: PublicUser | null = null;
let tasks: Task[] = [];
let filter: "all" | "today" | "upcoming" | "overdue" | "done" = "all";
let searchQuery = "";
let editingId: string | null = null;

// ----------------------------------------------------------------- helpers

function esc(s: string): string {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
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
  const time = new Intl.DateTimeFormat(getLocale(), {
    hour: "numeric",
    minute: "2-digit",
    timeZone: tz,
  }).format(new Date(task.dueAt));
  if (!task.done && task.dueAt < new Date().toISOString()) {
    return { text: `${t("task.overdue")} · ${time}`, cls: "due-overdue" };
  }
  if (dueDay === today) return { text: `${t("task.today")} · ${time}`, cls: "due-soon" };
  const tomorrow = utcIsoToLocal(
    new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    tz,
  ).slice(0, 10);
  if (dueDay === tomorrow) return { text: `${t("task.tomorrow")} · ${time}`, cls: "" };
  const date = new Intl.DateTimeFormat(getLocale(), {
    month: "short",
    day: "numeric",
    weekday: "short",
    timeZone: tz,
  }).format(new Date(task.dueAt));
  return { text: `${date} · ${time}`, cls: "" };
}

function updateOfflineBanner(): void {
  const banner = $("#offline-banner");
  const show = !navigator.onLine || loadQueue().length > 0;
  banner.hidden = !show;
}

// -------------------------------------------------------------------- chat

function addBubble(role: "user" | "assistant", content: string, chips: string[] = []): void {
  const list = $("#chat-list");
  $("#chat-empty").style.display = "none";
  const div = document.createElement("div");
  div.className = `bubble ${role}`;
  div.textContent = content;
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
  list.appendChild(div);
  list.scrollTop = list.scrollHeight;
}

async function loadChat(): Promise<void> {
  const { messages } = await api<{ messages: Array<{ role: "user" | "assistant"; content: string }> }>(
    "GET",
    "/api/chat",
  );
  $("#chat-list").innerHTML = "";
  if (messages.length === 0) {
    $("#chat-empty").style.display = "";
  }
  for (const m of messages) addBubble(m.role, m.content);
}

interface ChatResponse {
  tasks: Task[];
  reply: string;
  engine: "ai" | "fallback";
}

function localizedReply(res: ChatResponse): string {
  if (res.engine === "ai" && res.reply) return res.reply;
  if (res.tasks.length === 0) return t("chat.noTask");
  const titles = res.tasks.map((x) => x.title).join(", ");
  const base =
    res.tasks.length === 1
      ? t("chat.addedOne", { titles })
      : t("chat.addedMany", { count: res.tasks.length, titles });
  return res.engine === "fallback" ? `${base}\n${t("chat.aiUnavailable")}` : base;
}

async function sendChat(message: string): Promise<void> {
  addBubble("user", message);
  const thinking = document.createElement("div");
  thinking.className = "bubble assistant thinking";
  thinking.textContent = t("chat.thinking");
  $("#chat-list").appendChild(thinking);
  $("#chat-list").scrollTop = $("#chat-list").scrollHeight;
  try {
    const res = await api<ChatResponse>("POST", "/api/chat", {
      message,
      timezone: tz,
      locale: getLocale(),
    });
    thinking.remove();
    addBubble("assistant", localizedReply(res), res.tasks.map((x) => x.title));
    if (res.tasks.length > 0) await loadTasks();
  } catch (e) {
    thinking.remove();
    if (e instanceof OfflineError) {
      enqueue({ method: "POST", path: "/api/chat", chatMessage: message });
      addBubble("assistant", t("chat.queuedOffline"));
      updateOfflineBanner();
    } else {
      addBubble("assistant", t("common.error"));
    }
  }
}

// ------------------------------------------------------------------- tasks

async function loadTasks(): Promise<void> {
  const { tasks: list } = await api<{ tasks: Task[] }>("GET", "/api/tasks");
  tasks = list;
  renderTasks();
}

function visibleTasks(): Task[] {
  const today = todayLocal();
  return tasks.filter((task) => {
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const hay = `${task.title} ${task.notes ?? ""} ${task.category}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    switch (filter) {
      case "today":
        return !task.done && task.dueAt !== null && localDateOf(task.dueAt) === today;
      case "upcoming":
        return !task.done && task.dueAt !== null && localDateOf(task.dueAt) > today;
      case "overdue":
        return !task.done && task.dueAt !== null && task.dueAt < new Date().toISOString();
      case "done":
        return task.done;
      default:
        return true;
    }
  });
}

function renderTasks(): void {
  const list = $("#task-list");
  list.innerHTML = "";
  const vis = visibleTasks();
  $("#task-empty").hidden = vis.length > 0;
  $("#task-empty").textContent = t(searchQuery ? "tasks.emptySearch" : "tasks.empty");
  for (const task of vis) {
    const card = document.createElement("div");
    card.className = `task-card${task.done ? " done" : ""}`;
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
    card.innerHTML = `
      <span class="check ${task.done ? "on" : ""}" aria-hidden="true">${task.done ? "✓" : ""}</span>
      <span class="task-main">
        <span class="task-title">${esc(task.title)}</span>
        <span class="task-meta">${pills.join("")}</span>
      </span>`;
    const check = card.querySelector(".check") as HTMLElement;
    check.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void toggleDone(task);
    });
    card.addEventListener("click", () => openSheet(task));
    card.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") openSheet(task);
    });
    list.appendChild(card);
  }
}

async function toggleDone(task: Task): Promise<void> {
  task.done = !task.done;
  renderTasks();
  await apiMutation("PATCH", `/api/tasks/${task.id}`, { done: task.done, timezone: tz });
  await loadTasks().catch(() => undefined);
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

function openSheet(task: Task | null): void {
  editingId = task?.id ?? null;
  $("#sheet-title").textContent = t(task ? "task.editTitle" : "task.new");
  ($("#f-title") as HTMLInputElement).value = task?.title ?? "";
  ($("#f-due") as HTMLInputElement).value = task?.dueAt ? utcIsoToLocal(task.dueAt, tz) : "";
  ($("#f-priority") as HTMLSelectElement).value = task?.priority ?? "none";
  ($("#f-notes") as HTMLTextAreaElement).value = task?.notes ?? "";
  fillCategoryOptions(task?.category ?? "other");
  fillPriorityLabels();
  ($("#f-delete") as HTMLButtonElement).style.display = task ? "" : "none";
  $("#sheet-backdrop").hidden = false;
  $("#task-sheet").hidden = false;
  ($("#f-title") as HTMLInputElement).focus();
}

function closeSheet(): void {
  $("#sheet-backdrop").hidden = true;
  $("#task-sheet").hidden = true;
  editingId = null;
}

async function submitSheet(ev: Event): Promise<void> {
  ev.preventDefault();
  const dueRaw = ($("#f-due") as HTMLInputElement).value;
  const payload = {
    title: ($("#f-title") as HTMLInputElement).value.trim(),
    dueLocal: dueRaw ? dueRaw : null,
    priority: ($("#f-priority") as HTMLSelectElement).value as Priority,
    category: ($("#f-category") as HTMLSelectElement).value as Category,
    notes: ($("#f-notes") as HTMLTextAreaElement).value.trim() || null,
    timezone: tz,
  };
  if (!payload.title) return;
  if (editingId) {
    await apiMutation("PATCH", `/api/tasks/${editingId}`, payload);
  } else {
    await apiMutation("POST", "/api/tasks", payload);
  }
  closeSheet();
  await loadTasks().catch(() => undefined);
}

// -------------------------------------------------------------------- views

function showSignin(): void {
  $("#signin-view").hidden = false;
  $("#app-view").hidden = true;
}

function showApp(): void {
  $("#signin-view").hidden = true;
  $("#app-view").hidden = false;
}

function switchView(which: "chat" | "tasks"): void {
  $("#chat-view").hidden = which !== "chat";
  $("#tasks-view").hidden = which !== "tasks";
  $("#nav-chat").classList.toggle("active", which === "chat");
  $("#nav-tasks").classList.toggle("active", which === "tasks");
  if (which === "tasks") void loadTasks().catch(() => undefined);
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
  renderTasks();
  if (user) {
    await apiMutation("PATCH", "/api/me", { locale: loc });
  }
}

// -------------------------------------------------------------------- queue

async function flushQueue(): Promise<void> {
  if (!navigator.onLine) return;
  const q = loadQueue();
  if (q.length === 0) {
    updateOfflineBanner();
    return;
  }
  const remaining: QueuedRequest[] = [];
  for (const item of q) {
    try {
      if (item.chatMessage) {
        const res = await api<ChatResponse>("POST", "/api/chat", {
          message: item.chatMessage,
          timezone: tz,
          locale: getLocale(),
        });
        addBubble("assistant", localizedReply(res), res.tasks.map((x) => x.title));
      } else {
        await api(item.method, item.path, item.body);
      }
    } catch {
      remaining.push(item);
    }
  }
  saveQueue(remaining);
  updateOfflineBanner();
  if (remaining.length < q.length) await loadTasks().catch(() => undefined);
}

// --------------------------------------------------------------------- boot

async function boot(): Promise<void> {
  initLocale();
  applyI18n();
  const signinLang = $("#signin-lang") as HTMLSelectElement;
  const appLang = $("#app-lang") as HTMLSelectElement;
  fillLangSelect(signinLang);
  fillLangSelect(appLang);
  const onLang = (e: Event) => {
    const v = (e.target as HTMLSelectElement).value;
    if (LOCALES.includes(v as Locale)) void changeLocale(v as Locale);
  };
  signinLang.addEventListener("change", onLang);
  appLang.addEventListener("change", onLang);

  $("#nav-chat").addEventListener("click", () => switchView("chat"));
  $("#nav-tasks").addEventListener("click", () => switchView("tasks"));
  $("#signout-btn").addEventListener("click", async () => {
    await api("POST", "/auth/signout").catch(() => undefined);
    location.reload();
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
    const msg = input.value.trim();
    if (!msg) return;
    input.value = "";
    autoGrow();
    void sendChat(msg);
  });

  ($("#task-search") as HTMLInputElement).addEventListener("input", (ev) => {
    searchQuery = (ev.target as HTMLInputElement).value.trim();
    renderTasks();
  });
  $("#task-add").addEventListener("click", () => openSheet(null));
  $("#sheet-backdrop").addEventListener("click", closeSheet);
  $("#f-cancel").addEventListener("click", closeSheet);
  $("#task-form").addEventListener("submit", (ev) => void submitSheet(ev));
  $("#f-delete").addEventListener("click", async () => {
    if (!editingId) return;
    await apiMutation("DELETE", `/api/tasks/${editingId}`);
    closeSheet();
    await loadTasks().catch(() => undefined);
  });

  window.addEventListener("online", () => {
    updateOfflineBanner();
    void flushQueue();
  });
  window.addEventListener("offline", updateOfflineBanner);
  updateOfflineBanner();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }

  try {
    const { user: me } = await api<{ user: PublicUser }>("GET", "/api/me");
    user = me;
    showApp();
    renderFilters();
    await Promise.all([loadChat(), loadTasks()]);
    void flushQueue();
  } catch {
    showSignin();
  }
}

void boot();
