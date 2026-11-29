// Web Push: subscription endpoints and the cron-triggered reminder
// sender. VAPID private key lives only in the VAPID_PRIVATE_JWK secret
// (a JWK JSON); the public key is derived from it on demand.

import { msg, normalizeLocale } from "../shared/catalog";
import {
  sendPush,
  vapidPublicKey,
  type VapidJwk,
} from "../shared/pushcrypto";
import { error, json, newId, nowIso, type Env } from "./util";

interface UserRow {
  id: string;
  locale: string;
}

function parseVapid(env: Env): VapidJwk | null {
  if (!env.VAPID_PRIVATE_JWK) return null;
  try {
    return JSON.parse(env.VAPID_PRIVATE_JWK) as VapidJwk;
  } catch {
    return null;
  }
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

interface DueReminder {
  reminder_id: string;
  remind_at: string;
  task_id: string;
  task_title: string;
  due_at: string | null;
  user_id: string;
  locale: string;
}

const VAPID_SUBJECT = "mailto:akihiro152525@gmail.com";

/**
 * Cron entry point: deliver every reminder whose time has come.
 * A reminder is marked sent once processed — including when the user
 * has no subscriptions (it fired; there was simply nowhere to deliver)
 * — so the queue can never spin on an undeliverable row.
 */
export async function runReminders(env: Env): Promise<{ processed: number }> {
  const jwk = parseVapid(env);
  const { results } = await env.DB.prepare(
    `SELECT r.id AS reminder_id, r.remind_at, r.task_id, t.title AS task_title,
            t.due_at, r.user_id, u.locale
     FROM reminders r
     JOIN tasks t ON t.id = r.task_id
     JOIN users u ON u.id = r.user_id
     WHERE r.sent_at IS NULL AND r.remind_at <= ?1 AND t.deleted_at IS NULL
     ORDER BY r.remind_at ASC LIMIT 200`,
  )
    .bind(nowIso())
    .all<DueReminder>();

  let processed = 0;
  for (const r of results) {
    if (jwk) {
      const { results: subs } = await env.DB.prepare(
        "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?1",
      )
        .bind(r.user_id)
        .all<{ endpoint: string; p256dh: string; auth: string }>();
      if (subs.length > 0) {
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
        for (const sub of subs) {
          try {
            const status = await sendPush(sub, payload, {
              privateJwk: jwk,
              subject: VAPID_SUBJECT,
            });
            if (status === 404 || status === 410) {
              await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?1")
                .bind(sub.endpoint)
                .run();
            }
          } catch {
            // Delivery errors are transient; the reminder is still
            // marked sent to avoid a retry storm every 5 minutes.
          }
        }
      }
    }
    await env.DB.prepare("UPDATE reminders SET sent_at = ?1 WHERE id = ?2")
      .bind(nowIso(), r.reminder_id)
      .run();
    processed++;
  }
  return { processed };
}
