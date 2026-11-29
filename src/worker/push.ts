// Web Push: subscription endpoints, plus the global reminder pass
// used by the piggyback election and the (currently unregistrable)
// cron handler. The primary delivery path is the per-user Durable
// Object alarm (scheduler.ts); this pass is the fallback for users
// the alarm path does not manage, and it shares the same D1 delivery
// claims (reminders-core.ts), so the two paths can never double-send.

import { vapidPublicKey } from "../shared/pushcrypto";
import {
  deliverDueReminders,
  isAlarmManaged,
  parseVapid,
} from "./reminders-core";
import { error, json, newId, nowIso, type Env } from "./util";

interface UserRow {
  id: string;
  locale: string;
}

export async function handlePushKey(env: Env): Promise<Response> {
  const jwk = parseVapid(env);
  if (!jwk) return error(503, "push_not_configured");
  return json({ publicKey: vapidPublicKey(jwk) });
}

export async function handlePushSubscribe(
  req: Request,
  env: Env,
  user: UserRow,
): Promise<Response> {
  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const endpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
    const keys = (body?.keys ?? {}) as Record<string, unknown>;
    const p256dh = typeof keys.p256dh === "string" ? keys.p256dh : "";
    const auth = typeof keys.auth === "string" ? keys.auth : "";
    if (!endpoint.startsWith("https://") || !p256dh || !auth) {
      return error(400, "invalid_subscription");
    }
    await env.DB.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id,
         p256dh = excluded.p256dh, auth = excluded.auth`,
    )
      .bind(newId(), user.id, endpoint, p256dh, auth, nowIso())
      .run();
    return json({ ok: true });
  }
  if (req.method === "DELETE") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const endpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
    await env.DB.prepare(
      "DELETE FROM push_subscriptions WHERE endpoint = ?1 AND user_id = ?2",
    )
      .bind(endpoint, user.id)
      .run();
    return json({ ok: true });
  }
  return error(405, "method_not_allowed");
}

// ------------------------------------------------------------------ sender

/**
 * Fallback delivery pass: users with due reminders who are NOT
 * managed by a ReminderScheduler alarm (no fresh scheduler_state).
 * Alarm-managed users are skipped — their DO fires on time — and the
 * shared claim protocol makes even a race harmless.
 */
export async function runReminders(env: Env): Promise<{ processed: number }> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT r.user_id AS user_id FROM reminders r
     JOIN tasks t ON t.id = r.task_id
     WHERE r.sent_at IS NULL AND r.remind_at <= ?1 AND t.deleted_at IS NULL
     LIMIT 200`,
  )
    .bind(nowIso())
    .all<{ user_id: string }>();
  let processed = 0;
  for (const row of results) {
    if (await isAlarmManaged(env.DB, row.user_id)) continue;
    const r = await deliverDueReminders(env, row.user_id);
    processed += r.processed;
  }
  return { processed };
}
