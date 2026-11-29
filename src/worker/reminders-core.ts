// Reminder delivery core: claim-based, idempotent sending shared by
// the Durable Object alarm path (primary) and the piggyback / cron
// fallback in push.ts. D1 stays the source of truth; the per-user
// ReminderScheduler DO only holds an Alarm for the next wake time
// derived here (docs/DESIGN.md §12.8).

import { msg, normalizeLocale } from "../shared/catalog";
import { sendPush, type VapidJwk } from "../shared/pushcrypto";
import {
  nowIso,
  type Env,
  type SchedulerNamespaceLike,
  type SchedulerStubLike,
} from "./util";

export const MAX_ATTEMPTS = 5;
export const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000, 14_400_000];
export const STALE_CLAIM_MS = 600_000; // a 'sending' claim older than this is takeover-able
export const MAX_PER_RUN = 50;
export const ALARM_CAP_MS = 30 * 24 * 3_600_000; // re-derive at least monthly
export const MANAGED_WINDOW_MS = 26 * 3_600_000; // piggyback skips users fresher than this
export const RECONCILE_THROTTLE_MS = 3_600_000;

export const VAPID_SUBJECT = "mailto:akihiro152525@gmail.com";

export function parseVapid(env: Env): VapidJwk | null {
  if (!env.VAPID_PRIVATE_JWK) return null;
  try {
    return JSON.parse(env.VAPID_PRIVATE_JWK) as VapidJwk;
  } catch {
    return null;
  }
}

/** Delay before the next attempt, given how many attempts have run. */
export function retryDelayMs(attempts: number): number {
  const i = Math.min(Math.max(attempts - 1, 0), BACKOFF_MS.length - 1);
  return BACKOFF_MS[i] ?? BACKOFF_MS[BACKOFF_MS.length - 1] ?? 60_000;
}

export interface DueReminder {
  reminder_id: string;
  remind_at: string;
  task_id: string;
  task_title: string;
  due_at: string | null;
  user_id: string;
  locale: string;
}

// ------------------------------------------------------------ wake time

/**
 * The next instant at which this user's reminders need attention:
 * the earliest unsent reminder, the earliest pending retry, or the
 * moment a stale 'sending' claim becomes takeover-able — whichever
 * comes first. Null when nothing is pending.
 */
export async function nextWakeTime(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const candidates: string[] = [];
  // Unsent reminders with no in-flight delivery. A reminder whose
  // delivery is 'retry' or 'sending' is represented by the delivery
  // candidates below instead — counting its (past) remind_at here
  // would spin the alarm until the retry/takeover time arrives.
  const r = await db
    .prepare(
      `SELECT MIN(r.remind_at) AS wake FROM reminders r
       JOIN tasks t ON t.id = r.task_id
       WHERE r.user_id = ?1 AND r.sent_at IS NULL AND t.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM reminder_deliveries d
           WHERE d.reminder_id = r.id AND d.scheduled_at = r.remind_at
             AND d.status IN ('retry', 'sending')
         )`,
    )
    .bind(userId)
    .first<{ wake: string | null }>();
  if (r?.wake) candidates.push(r.wake);
  const retry = await db
    .prepare(
      `SELECT MIN(next_retry_at) AS wake FROM reminder_deliveries
       WHERE user_id = ?1 AND status = 'retry' AND next_retry_at IS NOT NULL`,
    )
    .bind(userId)
    .first<{ wake: string | null }>();
  if (retry?.wake) candidates.push(retry.wake);
  const stale = await db
    .prepare(
      `SELECT MIN(claimed_at) AS wake FROM reminder_deliveries
       WHERE user_id = ?1 AND status = 'sending' AND claimed_at IS NOT NULL`,
    )
    .bind(userId)
    .first<{ wake: string | null }>();
  if (stale?.wake) {
    candidates.push(new Date(Date.parse(stale.wake) + STALE_CLAIM_MS).toISOString());
  }
  if (candidates.length === 0) return null;
  return candidates.sort()[0] ?? null;
}

// ---------------------------------------------------------------- claims

/**
 * Own the delivery of (reminder_id, scheduled_at) or fail. First
 * claim inserts the row; later claims succeed only by taking over a
 * stale 'sending' row (crashed processor) or a due 'retry' row.
 */
export async function claimDelivery(
  db: D1Database,
  args: { reminderId: string; scheduledAt: string; userId: string; now: string },
): Promise<boolean> {
  const ins = await db
    .prepare(
      `INSERT INTO reminder_deliveries
         (reminder_id, scheduled_at, user_id, status, attempts, claimed_at, updated_at)
       VALUES (?1, ?2, ?3, 'sending', 1, ?4, ?4)
       ON CONFLICT(reminder_id, scheduled_at) DO NOTHING`,
    )
    .bind(args.reminderId, args.scheduledAt, args.userId, args.now)
    .run();
  if (ins.meta.changes === 1) return true;
  const staleBefore = new Date(Date.parse(args.now) - STALE_CLAIM_MS).toISOString();
  const upd = await db
    .prepare(
      `UPDATE reminder_deliveries
       SET status = 'sending', attempts = attempts + 1, claimed_at = ?3, updated_at = ?3
       WHERE reminder_id = ?1 AND scheduled_at = ?2 AND (
         (status = 'sending' AND claimed_at IS NOT NULL AND claimed_at <= ?4) OR
         (status = 'retry' AND next_retry_at IS NOT NULL AND next_retry_at <= ?3 AND attempts < ?5)
       )`,
    )
    .bind(args.reminderId, args.scheduledAt, args.now, staleBefore, MAX_ATTEMPTS)
    .run();
  return upd.meta.changes === 1;
}

interface DeliveryRow {
  status: string;
  attempts: number;
}

async function getDelivery(
  db: D1Database,
  reminderId: string,
  scheduledAt: string,
): Promise<DeliveryRow | null> {
  return db
    .prepare(
      "SELECT status, attempts FROM reminder_deliveries WHERE reminder_id = ?1 AND scheduled_at = ?2",
    )
    .bind(reminderId, scheduledAt)
    .first<DeliveryRow>();
}

async function markReminderSent(db: D1Database, reminderId: string, at: string): Promise<void> {
  await db
    .prepare("UPDATE reminders SET sent_at = ?1 WHERE id = ?2 AND sent_at IS NULL")
    .bind(at, reminderId)
    .run();
}

// -------------------------------------------------------------- delivery

export type DeliverOutcome =
  | "sent"
  | "no_subscription"
  | "retry"
  | "failed"
  | "skipped";

/**
 * Deliver one due reminder under the claim protocol. Never throws for
 * per-reminder problems; the caller decides about systemic errors.
 */
export async function deliverOne(
  env: Env,
  jwk: VapidJwk | null,
  r: DueReminder,
): Promise<DeliverOutcome> {
  const db = env.DB;
  const claimed = await claimDelivery(db, {
    reminderId: r.reminder_id,
    scheduledAt: r.remind_at,
    userId: r.user_id,
    now: nowIso(),
  });
  if (!claimed) {
    // Someone else owns (or owned) this delivery. If it already
    // reached a terminal state but the reminder row was never marked
    // (crash between the two writes), repair the reminder here so the
    // due set keeps shrinking.
    const existing = await getDelivery(db, r.reminder_id, r.remind_at);
    if (existing && (existing.status === "sent" || existing.status === "no_subscription" || existing.status === "failed")) {
      await markReminderSent(db, r.reminder_id, nowIso());
    }
    return "skipped";
  }

  const { results: subs } = await db
    .prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?1")
    .bind(r.user_id)
    .all<{ endpoint: string; p256dh: string; auth: string }>();

  const finish = async (
    status: string,
    fields: { lastStatus?: number | null; sentAt?: string | null; nextRetryAt?: string | null },
  ): Promise<void> => {
    await db
      .prepare(
        `UPDATE reminder_deliveries
         SET status = ?1, last_status = ?2, sent_at = ?3, next_retry_at = ?4, updated_at = ?5
         WHERE reminder_id = ?6 AND scheduled_at = ?7`,
      )
      .bind(
        status,
        fields.lastStatus ?? null,
        fields.sentAt ?? null,
        fields.nextRetryAt ?? null,
        nowIso(),
        r.reminder_id,
        r.remind_at,
      )
      .run();
  };

  if (!jwk || subs.length === 0) {
    // Fired, but there is nowhere to deliver (no VAPID key configured
    // or no subscriptions). Terminal, like the pre-alarm sender.
    const at = nowIso();
    await finish("no_subscription", { sentAt: at });
    await markReminderSent(db, r.reminder_id, at);
    return "no_subscription";
  }

  const locale = normalizeLocale(r.locale);
  const when = r.due_at
    ? new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(r.due_at))
    : "";
  const payload = JSON.stringify({
    title: msg(locale, "srv.pushTitle", { title: r.task_title }),
    body: when
      ? msg(locale, "srv.pushBodyDue", { when })
      : msg(locale, "srv.pushBodyPlain"),
    url: "/",
    taskId: r.task_id,
  });

  let deliveredStatus: number | null = null;
  let lastStatus: number | null = null;
  let goneCount = 0;
  let transient = false;
  for (const sub of subs) {
    try {
      const status = await sendPush(sub, payload, {
        privateJwk: jwk,
        subject: VAPID_SUBJECT,
      });
      lastStatus = status;
      if (status === 404 || status === 410) {
        goneCount++;
        await db
          .prepare("DELETE FROM push_subscriptions WHERE endpoint = ?1")
          .bind(sub.endpoint)
          .run();
      } else if (status >= 200 && status < 300) {
        deliveredStatus = status;
      } else {
        transient = true; // 429 / 5xx / anything unexpected
      }
    } catch {
      transient = true; // network-level failure
    }
  }

  const at = nowIso();
  if (deliveredStatus !== null) {
    await finish("sent", { lastStatus: deliveredStatus, sentAt: at });
    await markReminderSent(db, r.reminder_id, at);
    return "sent";
  }
  if (!transient && goneCount === subs.length) {
    // Every subscription is gone; the push service answered, there is
    // simply nothing left to deliver to. Terminal.
    await finish("sent", { lastStatus, sentAt: at });
    await markReminderSent(db, r.reminder_id, at);
    return "sent";
  }
  // Transient failure: retry with backoff, or give up terminally.
  const row = await getDelivery(db, r.reminder_id, r.remind_at);
  const attempts = row?.attempts ?? MAX_ATTEMPTS;
  if (attempts >= MAX_ATTEMPTS) {
    await finish("failed", { lastStatus });
    await markReminderSent(db, r.reminder_id, at);
    return "failed";
  }
  const nextRetryAt = new Date(Date.parse(at) + retryDelayMs(attempts)).toISOString();
  await finish("retry", { lastStatus, nextRetryAt });
  return "retry";
}

/**
 * One delivery pass over a single user's due reminders. Used by the
 * DO alarm handler; the global fallback in push.ts calls it per user.
 */
export async function deliverDueReminders(
  env: Env,
  userId: string,
  limit: number = MAX_PER_RUN,
): Promise<{ processed: number; more: boolean }> {
  const jwk = parseVapid(env);
  const { results } = await env.DB.prepare(
    `SELECT r.id AS reminder_id, r.remind_at, r.task_id, t.title AS task_title,
            t.due_at, r.user_id, u.locale
     FROM reminders r
     JOIN tasks t ON t.id = r.task_id
     JOIN users u ON u.id = r.user_id
     WHERE r.user_id = ?1 AND r.sent_at IS NULL AND r.remind_at <= ?2 AND t.deleted_at IS NULL
     ORDER BY r.remind_at ASC LIMIT ?3`,
  )
    .bind(userId, nowIso(), limit + 1)
    .all<DueReminder>();
  const more = results.length > limit;
  let processed = 0;
  for (const r of results.slice(0, limit)) {
    const outcome = await deliverOne(env, jwk, r);
    if (outcome !== "skipped") processed++;
  }
  return { processed, more };
}

// ------------------------------------------------------- alarm sync (DO)

/** The slice of DurableObjectStorage the scheduler logic needs. */
export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTimeMs: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/**
 * Re-derive the user's alarm from D1 and record the bookkeeping row.
 * Only calls setAlarm when the target actually changes (each setAlarm
 * is a billed row write). Returns the stored next wake (ISO) or null.
 */
export async function syncSchedulerAlarm(
  storage: AlarmStorage,
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const nowMs = Date.now();
  const nextIso = await nextWakeTime(db, userId);
  let target: number | null = nextIso ? Date.parse(nextIso) : null;
  if (target !== null && target - nowMs > ALARM_CAP_MS) target = nowMs + ALARM_CAP_MS;
  const current = await storage.getAlarm();
  if (target === null) {
    if (current !== null) await storage.deleteAlarm();
  } else if (current !== target) {
    await storage.setAlarm(target);
  }
  const stored = target === null ? null : new Date(target).toISOString();
  await db
    .prepare(
      `INSERT INTO scheduler_state (user_id, next_alarm_at, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(user_id) DO UPDATE SET next_alarm_at = excluded.next_alarm_at,
         updated_at = excluded.updated_at`,
    )
    .bind(userId, stored, new Date(nowMs).toISOString())
    .run();
  return stored;
}

/** True when the alarm path is actively managing this user. */
export async function isAlarmManaged(
  db: D1Database,
  userId: string,
  windowMs: number = MANAGED_WINDOW_MS,
): Promise<boolean> {
  const row = await db
    .prepare("SELECT updated_at FROM scheduler_state WHERE user_id = ?1")
    .bind(userId)
    .first<{ updated_at: string }>();
  if (!row) return false;
  return Date.now() - Date.parse(row.updated_at) < windowMs;
}

// ------------------------------------------------------- worker-side RPC

function schedulerStub(env: Env, userId: string): SchedulerStubLike | null {
  const ns = env.REMINDER_SCHEDULER as unknown as SchedulerNamespaceLike | undefined;
  if (!ns) return null;
  return ns.get(ns.idFromName(userId));
}

/** Ask the user's scheduler DO to re-derive its alarm. Never throws. */
export async function touchReminderScheduler(env: Env, userId: string): Promise<void> {
  const stub = schedulerStub(env, userId);
  if (!stub) return;
  try {
    await stub.reschedule();
  } catch {
    // Scheduling must never break the request that triggered it; the
    // boot-time reconcile and the piggyback fallback cover a miss.
  }
}

/** Boot-time reconcile, throttled per user. Never throws. */
export async function reconcileReminderScheduler(env: Env, userId: string): Promise<void> {
  try {
    if (await isAlarmManaged(env.DB, userId, RECONCILE_THROTTLE_MS)) return;
    await touchReminderScheduler(env, userId);
  } catch {
    // best effort only
  }
}

/** Account deletion: drop the DO's alarm and storage. Never throws. */
export async function destroyReminderScheduler(env: Env, userId: string): Promise<void> {
  const stub = schedulerStub(env, userId);
  if (!stub) return;
  try {
    await stub.destroy();
  } catch {
    // The D1 rows are already gone; a leftover empty DO is inert.
  }
}
