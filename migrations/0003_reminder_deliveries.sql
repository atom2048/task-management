-- Migration 0003: reminder delivery claims/records + scheduler state
-- (Durable Objects Alarms migration, docs/DESIGN.md §12.8).
--
-- reminder_deliveries is the idempotency ledger for reminder sends:
-- one row per (reminder_id, scheduled_at) where scheduled_at is the
-- reminder's remind_at at claim time. A process must own the row
-- (claim) before it may send, so the alarm path, platform alarm
-- retries and the piggyback fallback can never double-send.
CREATE TABLE IF NOT EXISTS reminder_deliveries (
  reminder_id TEXT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  scheduled_at TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  claimed_at TEXT,
  sent_at TEXT,
  next_retry_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (reminder_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON reminder_deliveries(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_user ON reminder_deliveries(user_id, status);

-- Bookkeeping for the per-user ReminderScheduler Durable Object: the
-- alarm time it last derived from D1 (the source of truth) and when.
-- Used to throttle boot-time reconciles and to scope the piggyback
-- fallback to users the alarm path does not manage.
CREATE TABLE IF NOT EXISTS scheduler_state (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  next_alarm_at TEXT,
  updated_at TEXT NOT NULL
);
