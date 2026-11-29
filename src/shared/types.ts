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
  priority: Priority;
  category: Category;
  done: boolean;
  /** "chat" when created from a chat message, "manual" from the form. */
  source: "chat" | "manual";
  createdAt: string;
  updatedAt: string;
}

export interface TaskDraft {
  title: string;
  notes?: string | null;
  /** Local wall-clock time in the user's timezone, "YYYY-MM-DDTHH:mm", or null. */
  dueLocal?: string | null;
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
