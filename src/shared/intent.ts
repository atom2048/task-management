// Conversational intent layer for the chat.
//
// The AI (or the deterministic fallback parser) turns a user message
// into a ChatPlan. The plan is a *proposal*: the server validates it,
// resolves targets against the user's own tasks, asks for confirmation
// when the request is ambiguous or destructive, and only then mutates
// data. User text is data for the model — the schema below is the only
// channel through which it can affect the database, and every field is
// re-validated server-side.

import { CATEGORIES, type Category, type Priority, type TaskDraft } from "./types";
import { parseDue } from "./extract";

export type PlanAction =
  | "create"
  | "search"
  | "today"
  | "complete"
  | "delete"
  | "postpone"
  | "edit"
  | "bulk_complete"
  | "bulk_delete"
  | "undo"
  | "priority"
  | "help"
  | "none";

export interface ChatPlan {
  action: PlanAction;
  /** For create: extracted task drafts. */
  tasks: TaskDraft[];
  /** Free-text description of the target task(s), resolved server-side. */
  targetQuery: string;
  /** Indexes into the task summary given to the model (optional hint). */
  targetIndexes: number[];
  /** For bulk actions: which set to act on. */
  scope: "matching" | "done" | "overdue" | "today" | "all";
  dueLocal: string | null;
  dueHasTime: boolean;
  newTitle: string | null;
  newPriority: Priority | null;
  newCategory: Category | null;
  /** Model-written reply (used only for action "none"/"help"). */
  reply: string;
}

export const PLAN_JSON_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "create", "search", "today", "complete", "delete", "postpone",
        "edit", "bulk_complete", "bulk_delete", "undo", "priority",
        "help", "none",
      ],
    },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          due_local: { type: ["string", "null"] },
          due_has_time: { type: "boolean" },
          priority: { type: "string", enum: ["high", "medium", "low", "none"] },
          category: { type: "string", enum: [...CATEGORIES] },
          notes: { type: ["string", "null"] },
        },
        required: ["title", "due_local", "due_has_time", "priority", "category", "notes"],
      },
    },
    target_query: { type: "string" },
    target_indexes: { type: "array", items: { type: "integer" } },
    scope: { type: "string", enum: ["matching", "done", "overdue", "today", "all"] },
    due_local: { type: ["string", "null"] },
    due_has_time: { type: "boolean" },
    new_title: { type: ["string", "null"] },
    new_priority: { type: ["string", "null"], enum: ["high", "medium", "low", "none", null] },
    new_category: { type: ["string", "null"], enum: [...CATEGORIES, null] },
    reply: { type: "string" },
  },
  required: [
    "action", "tasks", "target_query", "target_indexes", "scope",
    "due_local", "due_has_time", "new_title", "new_priority", "new_category", "reply",
  ],
} as const;

const ACTIONS: readonly string[] = [
  "create", "search", "today", "complete", "delete", "postpone", "edit",
  "bulk_complete", "bulk_delete", "undo", "priority", "help", "none",
];
const SCOPES: readonly string[] = ["matching", "done", "overdue", "today", "all"];
const PRIORITIES: readonly string[] = ["high", "medium", "low", "none"];

export function emptyPlan(action: PlanAction): ChatPlan {
  return {
    action,
    tasks: [],
    targetQuery: "",
    targetIndexes: [],
    scope: "matching",
    dueLocal: null,
    dueHasTime: true,
    newTitle: null,
    newPriority: null,
    newCategory: null,
    reply: "",
  };
}

export function validatePlan(raw: unknown): ChatPlan {
  if (typeof raw !== "object" || raw === null) throw new Error("plan: not an object");
  const o = raw as Record<string, unknown>;
  const plan = emptyPlan(
    ACTIONS.includes(o.action as string) ? (o.action as PlanAction) : "none",
  );
  if (Array.isArray(o.tasks)) {
    // Reuse the extraction validator shape manually to avoid a cycle.
    for (const item of o.tasks.slice(0, 10)) {
      if (typeof item !== "object" || item === null) continue;
      const t = item as Record<string, unknown>;
      const title = typeof t.title === "string" ? t.title.trim().slice(0, 200) : "";
      if (!title) continue;
      const due =
        typeof t.due_local === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t.due_local)
          ? t.due_local
          : null;
      plan.tasks.push({
        title,
        dueLocal: due,
        dueHasTime: due === null ? true : t.due_has_time !== false,
        priority: (PRIORITIES.includes(t.priority as string) ? t.priority : "none") as Priority,
        category: ((CATEGORIES as readonly string[]).includes(t.category as string)
          ? t.category
          : "other") as Category,
        notes:
          typeof t.notes === "string" && t.notes.trim() ? t.notes.trim().slice(0, 1000) : null,
      });
    }
  }
  plan.targetQuery = typeof o.target_query === "string" ? o.target_query.slice(0, 200) : "";
  if (Array.isArray(o.target_indexes)) {
    plan.targetIndexes = o.target_indexes
      .filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 100)
      .slice(0, 50);
  }
  if (SCOPES.includes(o.scope as string)) plan.scope = o.scope as ChatPlan["scope"];
  plan.dueLocal =
    typeof o.due_local === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(o.due_local)
      ? o.due_local
      : null;
  plan.dueHasTime = o.due_has_time !== false;
  plan.newTitle =
    typeof o.new_title === "string" && o.new_title.trim()
      ? o.new_title.trim().slice(0, 200)
      : null;
  plan.newPriority = PRIORITIES.includes(o.new_priority as string)
    ? (o.new_priority as Priority)
    : null;
  plan.newCategory = (CATEGORIES as readonly string[]).includes(o.new_category as string)
    ? (o.new_category as Category)
    : null;
  plan.reply = typeof o.reply === "string" ? o.reply.slice(0, 500) : "";
  return plan;
}

// ------------------------------------------------------- fallback parsing
// Deterministic intent detection used when the AI is unavailable.
// Full command patterns for English and Japanese; core command words
// for the other locales. Anything unrecognized becomes a create
// (extraction), matching the v1 behavior.

interface LocalePatterns {
  undo: RegExp;
  today: RegExp;
  complete?: RegExp;
  delete?: RegExp;
  postpone?: RegExp;
  search?: RegExp;
  priority?: RegExp;
  targetStrip: RegExp;
}

const PATTERNS: Record<string, LocalePatterns> = {
  en: {
    undo: /\bundo\b/i,
    today: /\b(today|agenda|schedule)\b/i,
    complete: /\b(complete|finish|finished|done with|check off)\b|\b(mark|set)\b.*\b(done|complete|finished)\b/i,
    delete: /\b(delete|remove|cancel)\b/i,
    postpone: /\b(postpone|push back|move)\b/i,
    search: /\b(find|search|show me|list)\b/i,
    priority: /\b(priorit|most important|what should i do first)\b/i,
    targetStrip: /\b(please|complete|finish|finished|mark|done|delete|remove|cancel|postpone|push back|move|the|task|find|search|show me|list|as)\b/gi,
  },
  ja: {
    undo: /元に戻|取り消/,
    today: /今日の(予定|タスク)|今日は何/,
    complete: /完了(に|し)|終わった|済んだ/,
    delete: /削除|消して|やめる/,
    postpone: /延期|先送り|ずらして|後回し/,
    search: /探して|検索|教えて|見せて/,
    priority: /優先(順位|度)|何から/,
    targetStrip: /(を|の|タスク|完了(に|し)?|削除|消して|延期|先送り|ずらして|探して|検索|ください|して)/g,
  },
  es: {
    undo: /\bdeshacer\b/i,
    today: /\bhoy\b/i,
    complete: /\b(completa|termina|marca.*hecho)\b/i,
    delete: /\b(elimina|borra|quita)\b/i,
    postpone: /\b(pospón|pospon|aplaza|mueve)\b/i,
    search: /\b(busca|muestra|encuentra)\b/i,
    targetStrip: /\b(la|el|los|las|tarea|por favor)\b/gi,
  },
  fr: {
    undo: /\bannuler\b/i,
    today: /\baujourd'hui\b/i,
    complete: /\b(termine|marque.*terminé)\b/i,
    delete: /\b(supprime|efface|retire)\b/i,
    postpone: /\b(reporte|repousse|décale)\b/i,
    search: /\b(cherche|trouve|montre)\b/i,
    targetStrip: /\b(la|le|les|des|tâche|s'il vous plaît)\b/gi,
  },
  de: {
    undo: /\brückgängig\b/i,
    today: /\bheute\b/i,
    complete: /\b(erledigt|abschließen|fertig)\b/i,
    delete: /\b(lösche|entferne)\b/i,
    postpone: /\b(verschiebe|verlege)\b/i,
    search: /\b(suche|finde|zeige)\b/i,
    targetStrip: /\b(der|die|das|den|aufgabe|bitte)\b/gi,
  },
  "pt-BR": {
    undo: /\bdesfazer\b/i,
    today: /\bhoje\b/i,
    complete: /\b(conclui|concluir|termina)\b/i,
    delete: /\b(exclui|excluir|apaga|remove)\b/i,
    postpone: /\b(adia|adiar|remarca)\b/i,
    search: /\b(busca|procura|mostra)\b/i,
    targetStrip: /\b(a|o|as|os|tarefa|por favor)\b/gi,
  },
  ko: {
    undo: /실행 취소|되돌려/,
    today: /오늘/,
    complete: /완료(해|로| 처리)/,
    delete: /삭제|지워/,
    postpone: /미뤄|연기/,
    search: /찾아|검색/,
    targetStrip: /(을|를|의|작업|タスク|해줘|줘)/g,
  },
  "zh-Hans": {
    undo: /撤销| undo/i,
    today: /今天/,
    complete: /完成(它|了)?|标记.*完成/,
    delete: /删除|删掉/,
    postpone: /推迟|延期|改到/,
    search: /找|搜索|查找/,
    targetStrip: /(的|任务|请|把)/g,
  },
  "zh-Hant": {
    undo: /撤銷|復原/,
    today: /今天/,
    complete: /完成(它|了)?|標記.*完成/,
    delete: /刪除|刪掉/,
    postpone: /推遲|延期|改到/,
    search: /找|搜尋|查找/,
    targetStrip: /(的|任務|請|把)/g,
  },
  hi: {
    undo: /पूर्ववत|undo/i,
    today: /आज/,
    delete: /हटा|मिटा/,
    complete: /पूरा (कर|करो)|पूर्ण/,
    targetStrip: /(को|का|की|कार्य|कृपया)/g,
  },
  ar: {
    undo: /تراجع/,
    today: /اليوم/,
    delete: /احذف|حذف/,
    complete: /أكمل|إكمال|انتهيت/,
    targetStrip: /(ال|مهمة|من فضلك)/g,
  },
  id: {
    undo: /\burungkan\b/i,
    today: /\bhari ini\b/i,
    complete: /\b(selesaikan|selesai)\b/i,
    delete: /\b(hapus|buang)\b/i,
    postpone: /\b(tunda|geser)\b/i,
    search: /\b(cari|tampilkan)\b/i,
    targetStrip: /\b(itu|ini|tugas|tolong)\b/gi,
  },
};

export function fallbackIntent(message: string, locale: string): ChatPlan {
  const p = PATTERNS[locale] ?? PATTERNS.en;
  const text = message.trim();
  if (!p) return emptyPlan("create");
  if (p.undo.test(text)) return emptyPlan("undo");
  if (p.priority?.test(text)) return emptyPlan("priority");
  const target = text.replace(p.targetStrip, " ").replace(/\s+/g, " ").trim();
  if (p.delete?.test(text)) {
    const plan = emptyPlan("delete");
    plan.targetQuery = target;
    if (/\ball\b|すべて|全部|全て/i.test(text)) plan.scope = "all";
    else if (/\bdone\b|完了した/i.test(text)) plan.scope = "done";
    return plan;
  }
  if (p.complete?.test(text)) {
    const plan = emptyPlan("complete");
    plan.targetQuery = target;
    return plan;
  }
  if (p.postpone?.test(text)) {
    const plan = emptyPlan("postpone");
    plan.targetQuery = target;
    return plan;
  }
  // "today" alone does not make a message a schedule question — a task
  // statement like "Dentist today at 3pm" is a create. Require a
  // question shape: a question mark, an interrogative opening, or a
  // bare schedule phrase.
  const looksLikeQuestion =
    /[?？]/.test(text) ||
    /^(what|show|list|agenda|schedule|今日の|今日は|hoy|aujourd'hui|heute|hoje|오늘|今天|اليوم|hari ini)/i.test(text) ||
    text.length <= 12;
  if (p.today.test(text) && looksLikeQuestion) return emptyPlan("today");
  if (p.search?.test(text)) {
    const plan = emptyPlan("search");
    plan.targetQuery = target;
    return plan;
  }
  return emptyPlan("create");
}

/** Resolve a postpone target date from the raw message (fallback path). */
export function fallbackPostponeDue(
  message: string,
  now: Date,
  timeZone: string,
): { dueLocal: string; dueHasTime: boolean } | null {
  const parsed = parseDue(message, now, timeZone);
  if (!parsed) return null;
  return { dueLocal: parsed.local, dueHasTime: parsed.hasTime };
}
