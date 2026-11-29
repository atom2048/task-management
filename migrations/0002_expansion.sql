-- task-management expansion schema (商用品質拡張, 2026-11-29)
-- Stage A: sync foundation (soft delete, subtasks, recurrence fields,
-- reminders, tags, push, idempotency, undo log, usage counters).
-- Stage B: pending chat actions + localized chat history.
-- All statements are additive; 0001 data is preserved.

ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;
ALTER TABLE tasks ADD COLUMN deleted_at TEXT;
ALTER TABLE tasks ADD COLUMN due_has_time INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN recurrence TEXT;
ALTER TABLE tasks ADD COLUMN series_id TEXT;

CREATE INDEX IF NOT EXISTS idx_tasks_user_updated ON tasks(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_series ON tasks(series_id);

CREATE TABLE IF NOT EXISTS tags (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_tags_user ON tags(user_id);

CREATE TABLE IF NOT EXISTS task_tags (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags(tag_id);

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  remind_at TEXT NOT NULL,
  sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(sent_at, remind_at);
CREATE INDEX IF NOT EXISTS idx_reminders_task ON reminders(task_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

-- One row per (user, idempotency key): the stored response is replayed
-- verbatim when the same mutation is retried, so retries never duplicate.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

-- Undo log: every mutation records its inverse. group_id ties together
-- the rows produced by one user action (e.g. a bulk chat command) so a
-- single Undo reverts the whole action.
CREATE TABLE IF NOT EXISTS action_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'update', 'delete', 'restore')),
  task_id TEXT NOT NULL,
  before TEXT,
  undone_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_action_log_user ON action_log(user_id, undone_at, created_at);

-- Chat actions that need the user's confirmation before executing
-- (ambiguous targets, destructive bulk operations).
CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Generic counters: AI usage caps (scope 'ai', bucket = YYYY-MM-DD) and
-- per-user rate limits (scope 'rl', bucket = epoch minute).
CREATE TABLE IF NOT EXISTS usage_counters (
  scope TEXT NOT NULL,
  subject TEXT NOT NULL,
  bucket TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, subject, bucket)
);

-- Localized assistant history: when set, the client renders the message
-- from i18n_key + i18n_params in the *current* UI locale instead of the
-- stored content snapshot.
ALTER TABLE chat_messages ADD COLUMN i18n_key TEXT;
ALTER TABLE chat_messages ADD COLUMN i18n_params TEXT;
