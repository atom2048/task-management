// Shared types used by the Worker, the client and the tests.

export type Priority = "high" | "medium" | "low" | "none";

export const CATEGORIES = [
  "work",
  "personal",
  "shopping",
  "health",
  "finance",
  "study",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Task {
  id: string;
  userId: string;
  title: string;
  notes: string | null;
  /** ISO 8601 UTC instant, or null when the task has no due date. */
  dueAt: string | null;
  /**
   * True when dueAt carries a meaningful time of day. False means the
   * user named a date only — the UI shows the date without a time and
   * nothing may invent one.
   */
  dueHasTime: boolean;
  priority: Priority;
  category: Category;
  done: boolean;
  /** "chat" when created from a chat message, "manual" from the form. */
  source: "chat" | "manual";
  /** Parent task id for subtasks (one level), else null. */
  parentId: string | null;
  /** Recurrence rule JSON object, or null. See shared/recurrence.ts. */
  recurrence: import("./recurrence").RecurrenceRule | null;
  /** Id shared by all occurrences of a recurring series (the first task's id). */
  seriesId: string | null;
  /** Soft-delete tombstone (ISO instant) or null. */
  deletedAt: string | null;
  /** Earliest unsent reminder instant for this task, or null. */
  remindAt: string | null;
  /** Tag ids assigned to this task. */
  tagIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Tag {
  id: string;
  userId: string;
  name: string;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDraft {
  title: string;
  notes?: string | null;
  /** Local wall-clock time in the user's timezone, "YYYY-MM-DDTHH:mm", or null. */
  dueLocal?: string | null;
  /** False when dueLocal names a date only (its time part is a placeholder). */
  dueHasTime?: boolean;
  priority: Priority;
  category: Category;
}

/** Result of one extraction pass over a user message. */
export interface ExtractionResult {
  tasks: TaskDraft[];
  /** Short human-readable reply the assistant shows in the chat. */
  reply: string;
  /** Which extractor produced this result. */
  engine: "ai" | "fallback";
}

export interface ChatMessage {
  id: string;
  userId: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  picture: string | null;
  locale: string;
}
