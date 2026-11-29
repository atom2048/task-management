// task-management Worker: API + Google OAuth + Workers AI extraction.
// Static files are served by Workers Static Assets; wrangler.toml sets
// run_worker_first for /api/* and /auth/* so this code always handles them.

import {
  parseCookies,
  pkceChallenge,
  pkceVerifier,
  randomToken,
  serializeCookie,
  sha256Hex,
  signValue,
  verifySignedValue,
} from "../shared/session";
import type { PublicUser } from "../shared/types";
import { handleChat, handleChatConfirm } from "./chat";
import { buildGoogleAuthUrl, exchangeCode, fetchProfile } from "./oauth";
import { handlePushKey, handlePushSubscribe, runReminders } from "./push";
import {
  destroyReminderScheduler,
  reconcileReminderScheduler,
  touchReminderScheduler,
} from "./reminders-core";
import { handleSync } from "./sync";
import {
  getTaskRow,
  insertTask,
  listTags,
  listTasks,
  performUndo,
  rowToTag,
  softDeleteTask,
  toFullTask,
  updateTask,
  type TagRow,
} from "./tasks";
import {
  bumpCounter,
  csrfOk,
  error,
  json,
  minuteBucket,
  newId,
  nowIso,
  withSecurityHeaders,
  type Env,
} from "./util";
import { isUuid, sanitizeTaskInput, sanitizeTaskPatch, sanitizeTitle } from "./validate";

export type { Env };

const SESSION_COOKIE = "tm_session";
const OAUTH_COOKIE = "tm_oauth";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

interface UserRow {
  id: string;
  google_sub: string;
  email: string;
  name: string;
  picture: string | null;
  locale: string;
}

function toPublicUser(r: UserRow): PublicUser {
  return { id: r.id, email: r.email, name: r.name, picture: r.picture, locale: r.locale };
}

// ----------------------------------------------------------------- sessions

async function createSession(env: Env, userId: string): Promise<string> {
  const token = randomToken(32);
  const idHash = await sha256Hex(token);
  const created = nowIso();
  const expires = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
  )
    .bind(idHash, userId, created, expires)
    .run();
  return signValue(token, env.SESSION_SECRET);
}

async function currentUser(req: Request, env: Env): Promise<UserRow | null> {
  const cookies = parseCookies(req.headers.get("Cookie"));
  const signed = cookies[SESSION_COOKIE];
  if (!signed) return null;
  const token = await verifySignedValue(signed, env.SESSION_SECRET);
  if (!token) return null;
  const idHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ?1 AND s.expires_at > ?2`,
  )
    .bind(idHash, nowIso())
    .first<UserRow>();
  return row ?? null;
}

async function destroySession(req: Request, env: Env): Promise<void> {
  const cookies = parseCookies(req.headers.get("Cookie"));
  const signed = cookies[SESSION_COOKIE];
  if (!signed) return;
  const token = await verifySignedValue(signed, env.SESSION_SECRET);
  if (!token) return;
  await env.DB.prepare("DELETE FROM sessions WHERE id = ?1")
    .bind(await sha256Hex(token))
    .run();
}

// -------------------------------------------------------------------- OAuth

async function handleAuthGoogle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const state = randomToken(24);
  const verifier = pkceVerifier();
  const challenge = await pkceChallenge(verifier);
  const payload = JSON.stringify({ state, verifier });
  const signed = await signValue(encodeURIComponent(payload), env.SESSION_SECRET);
  const redirectUri = `${url.origin}/auth/callback`;
  const location = buildGoogleAuthUrl({
    clientId: env.GOOGLE_CLIENT_ID,
    redirectUri,
    state,
    codeChallenge: challenge,
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Set-Cookie": serializeCookie(OAUTH_COOKIE, signed, { maxAge: 600 }),
    },
  });
}

async function handleAuthCallback(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookies = parseCookies(req.headers.get("Cookie"));
  const signed = cookies[OAUTH_COOKIE];
  if (!code || !state || !signed) return error(400, "oauth_invalid_request");
  const payloadRaw = await verifySignedValue(signed, env.SESSION_SECRET);
  if (!payloadRaw) return error(400, "oauth_bad_state");
  let payload: { state: string; verifier: string };
  try {
    payload = JSON.parse(decodeURIComponent(payloadRaw)) as { state: string; verifier: string };
  } catch {
    return error(400, "oauth_bad_state");
  }
  if (payload.state !== state) return error(400, "oauth_state_mismatch");

  const tokens = await exchangeCode({
    code,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: `${url.origin}/auth/callback`,
    codeVerifier: payload.verifier,
  });
  const profile = await fetchProfile(tokens.access_token);
  if (!profile.email_verified) return error(403, "oauth_email_unverified");

  const existing = await env.DB.prepare("SELECT * FROM users WHERE google_sub = ?1")
    .bind(profile.sub)
    .first<UserRow>();
  let userId: string;
  const ts = nowIso();
  if (existing) {
    userId = existing.id;
    await env.DB.prepare(
      "UPDATE users SET email = ?1, name = ?2, picture = ?3, updated_at = ?4 WHERE id = ?5",
    )
      .bind(profile.email, profile.name, profile.picture ?? null, ts, userId)
      .run();
  } else {
    userId = newId();
    await env.DB.prepare(
      `INSERT INTO users (id, google_sub, email, name, picture, locale, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'en', ?6, ?6)`,
    )
      .bind(userId, profile.sub, profile.email, profile.name, profile.picture ?? null, ts)
      .run();
  }

  const sessionCookie = await createSession(env, userId);
  const headers = new Headers({ Location: "/" });
  headers.append(
    "Set-Cookie",
    serializeCookie(SESSION_COOKIE, sessionCookie, { maxAge: SESSION_TTL_SECONDS }),
  );
  headers.append("Set-Cookie", serializeCookie(OAUTH_COOKIE, "", { maxAge: 0 }));
  return new Response(null, { status: 302, headers });
}

// ---------------------------------------------------------------------- API

async function handleTasks(req: Request, env: Env, user: UserRow): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    let tasks = await listTasks(env.DB, user.id);
    if (q) {
      tasks = tasks.filter((t) =>
        `${t.title} ${t.notes ?? ""} ${t.category}`.toLowerCase().includes(q),
      );
    }
    tasks.sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.dueAt === null && b.dueAt !== null) return 1;
      if (a.dueAt !== null && b.dueAt === null) return -1;
      if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
      return a.createdAt > b.createdAt ? -1 : 1;
    });
    return json({ tasks });
  }
  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return error(400, "invalid_body");
    const input = sanitizeTaskInput(body);
    if (!input) return error(400, "title_required");
    if (input.parentId && !(await getTaskRow(env.DB, user.id, input.parentId))) {
      return error(400, "parent_not_found");
    }
    const task = await insertTask(env.DB, user.id, input, "manual", {
      log: true,
      id: isUuid(body.id) ? body.id : undefined,
    });
    return json({ task }, 201);
  }
  return error(405, "method_not_allowed");
}

async function handleTaskById(
  req: Request,
  env: Env,
  user: UserRow,
  id: string,
): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "POST" && url.pathname.endsWith("/restore")) {
    const row = await getTaskRow(env.DB, user.id, id);
    if (!row) return error(404, "task_not_found");
    const res = await updateTask(env.DB, user.id, id, { deletedAt: null }, { log: true });
    return json({ task: res?.task });
  }
  const existing = await getTaskRow(env.DB, user.id, id);
  if (!existing) return error(404, "task_not_found");
  if (req.method === "DELETE") {
    if (url.searchParams.get("hard") === "1") {
      await env.DB.prepare("DELETE FROM tasks WHERE id = ?1 AND user_id = ?2")
        .bind(id, user.id)
        .run();
      return json({ ok: true });
    }
    await softDeleteTask(env.DB, user.id, id, { log: true });
    return json({ ok: true });
  }
  if (req.method === "PATCH") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return error(400, "invalid_body");
    const patch = sanitizeTaskPatch(body);
    const timeZone = typeof body.timezone === "string" ? body.timezone : "UTC";
    if (patch.parentId && patch.parentId === id) return error(400, "parent_self");
    if (patch.parentId && !(await getTaskRow(env.DB, user.id, patch.parentId))) {
      return error(400, "parent_not_found");
    }
    const res = await updateTask(env.DB, user.id, id, patch, { log: true, timeZone });
    if (!res) return error(404, "task_not_found");
    return json({ task: res.task, spawnedId: res.spawnedId });
  }
  if (req.method === "GET") {
    return json({ task: await toFullTask(env.DB, existing) });
  }
  return error(405, "method_not_allowed");
}

async function handleTags(req: Request, env: Env, user: UserRow): Promise<Response> {
  if (req.method === "GET") {
    const tags = (await listTags(env.DB, user.id)).filter((t) => !t.deletedAt);
    return json({ tags });
  }
  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const name = sanitizeTitle(body?.name).slice(0, 50);
    if (!name) return error(400, "name_required");
    const existing = await env.DB.prepare(
      "SELECT * FROM tags WHERE user_id = ?1 AND name = ?2",
    )
      .bind(user.id, name)
      .first<TagRow>();
    if (existing) {
      if (existing.deleted_at) {
        await env.DB.prepare("UPDATE tags SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2")
          .bind(nowIso(), existing.id)
          .run();
      }
      const row = await env.DB.prepare("SELECT * FROM tags WHERE id = ?1")
        .bind(existing.id)
        .first<TagRow>();
      return json({ tag: rowToTag(row as TagRow) });
    }
    const tag: TagRow = {
      id: isUuid(body?.id) ? (body.id as string) : newId(),
      user_id: user.id,
      name,
      deleted_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    await env.DB.prepare(
      "INSERT INTO tags (id, user_id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
    )
      .bind(tag.id, tag.user_id, tag.name, tag.created_at)
      .run();
    return json({ tag: rowToTag(tag) }, 201);
  }
  return error(405, "method_not_allowed");
}

async function handleTagById(req: Request, env: Env, user: UserRow, id: string): Promise<Response> {
  if (req.method === "DELETE") {
    await env.DB.prepare(
      "UPDATE tags SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2 AND user_id = ?3",
    )
      .bind(nowIso(), id, user.id)
      .run();
    return json({ ok: true });
  }
  return error(405, "method_not_allowed");
}

// -------------------------------------------------------------------- entry

async function routeRequest(
  req: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/auth/google" && req.method === "GET") {
      return handleAuthGoogle(req, env);
    }
    if (path === "/auth/callback" && req.method === "GET") {
      try {
        return await handleAuthCallback(req, env);
      } catch {
        return error(502, "oauth_exchange_failed");
      }
    }
    if (path === "/auth/signout" && req.method === "POST") {
      if (!csrfOk(req)) return error(403, "csrf_failed");
      await destroySession(req, env);
      return json(
        { ok: true },
        200,
        { "Set-Cookie": serializeCookie(SESSION_COOKIE, "", { maxAge: 0 }) },
      );
    }

    if (path.startsWith("/api/")) {
      // Health is public on purpose (monitoring): it reveals only
      // liveness and binding presence, never user data.
      if (path === "/api/health" && req.method === "GET") {
        let dbOk = false;
        try {
          await env.DB.prepare("SELECT 1").first();
          dbOk = true;
        } catch {
          dbOk = false;
        }
        return json(
          { ok: dbOk, db: dbOk, ai: Boolean(env.AI), version: env.APP_VERSION ?? "dev" },
          dbOk ? 200 : 503,
        );
      }
      const user = await currentUser(req, env);
      if (!user) return error(401, "unauthorized");
      if (req.method !== "GET" && !csrfOk(req)) return error(403, "csrf_failed");

      // Reminder delivery is event-driven via the per-user
      // ReminderScheduler Durable Object alarm (see reminders-core.ts
      // and docs/DESIGN.md §12.8): every reminder-changing route below
      // asks the DO to re-derive its alarm, and /api/me reconciles on
      // app boot. This piggyback pass is only the fallback for users
      // the alarm path does not manage — the account's free cron
      // budget is fully used by other Yunedia services, so no cron is
      // registered. A 4-minute bucket counter elects one request to
      // run the (claim-guarded) fallback pass in the background.
      if (ctx && typeof ctx.waitUntil === "function") {
        const bucket = String(Math.floor(Date.now() / 240000));
        const elected = await bumpCounter(env.DB, "cron", "reminders", bucket);
        if (elected === 1) {
          ctx.waitUntil(runReminders(env).catch(() => {}));
        }
      }

      // Per-user rate limits (D1 counters, minute buckets). Chat is
      // stricter because each call can spend Workers AI neurons.
      if (req.method !== "GET") {
        const bucket = minuteBucket();
        const mutationCount = await bumpCounter(env.DB, "rl", user.id, bucket);
        if (mutationCount > 120) return error(429, "rate_limited");
        if (path === "/api/chat") {
          const chatCount = await bumpCounter(env.DB, "rl-chat", user.id, bucket);
          if (chatCount > 30) return error(429, "rate_limited");
        }
      }

      // Ask the user's ReminderScheduler DO to re-derive its alarm
      // after any route that can change reminders. Fire-and-forget:
      // scheduling must never fail or delay the actual request.
      const touchScheduler = () => {
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(touchReminderScheduler(env, user.id));
        } else {
          void touchReminderScheduler(env, user.id);
        }
      };

      if (path === "/api/me" && req.method === "GET") {
        // App boot: reconcile the alarm with D1 (throttled to 1/hour
        // per user inside reconcileReminderScheduler).
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(reconcileReminderScheduler(env, user.id));
        } else {
          void reconcileReminderScheduler(env, user.id);
        }
        return json({ user: toPublicUser(user) });
      }
      if (path === "/api/me" && req.method === "DELETE") {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (body?.confirm !== true) return error(400, "confirm_required");
        // FK cascades remove tasks, tags, messages, sessions, push
        // subscriptions, idempotency keys and the action log.
        await env.DB.prepare("DELETE FROM users WHERE id = ?1").bind(user.id).run();
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(destroyReminderScheduler(env, user.id));
        } else {
          void destroyReminderScheduler(env, user.id);
        }
        return json(
          { ok: true },
          200,
          { "Set-Cookie": serializeCookie(SESSION_COOKIE, "", { maxAge: 0 }) },
        );
      }
      if (path === "/api/export" && req.method === "GET") {
        const tasks = await listTasks(env.DB, user.id, { includeDeleted: true });
        const tags = await listTags(env.DB, user.id);
        const { results: messages } = await env.DB.prepare(
          "SELECT role, content, created_at FROM chat_messages WHERE user_id = ?1 ORDER BY created_at ASC",
        )
          .bind(user.id)
          .all();
        return json(
          {
            exportedAt: nowIso(),
            user: { email: user.email, name: user.name },
            tasks,
            tags,
            chatMessages: messages,
          },
          200,
          { "Content-Disposition": 'attachment; filename="yunedia-tasks-export.json"' },
        );
      }
      if (path === "/api/me" && req.method === "PATCH") {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        const locale = typeof body?.locale === "string" ? body.locale.slice(0, 16) : user.locale;
        await env.DB.prepare("UPDATE users SET locale = ?1, updated_at = ?2 WHERE id = ?3")
          .bind(locale, nowIso(), user.id)
          .run();
        return json({ user: toPublicUser({ ...user, locale }) });
      }
      if (path === "/api/tasks") {
        const res = await handleTasks(req, env, user);
        if (req.method !== "GET") touchScheduler();
        return res;
      }
      const restoreMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/restore$/.exec(path);
      if (restoreMatch && req.method === "POST") {
        const res = await handleTaskById(req, env, user, restoreMatch[1] as string);
        touchScheduler();
        return res;
      }
      const taskMatch = /^\/api\/tasks\/([0-9a-f-]{36})$/.exec(path);
      if (taskMatch) {
        const res = await handleTaskById(req, env, user, taskMatch[1] as string);
        if (req.method !== "GET") touchScheduler();
        return res;
      }
      if (path === "/api/tags") return handleTags(req, env, user);
      const tagMatch = /^\/api\/tags\/([0-9a-f-]{36})$/.exec(path);
      if (tagMatch) return handleTagById(req, env, user, tagMatch[1] as string);
      if (path === "/api/chat") {
        const res = await handleChat(req, env, user);
        touchScheduler();
        return res;
      }
      if (path === "/api/chat/confirm") {
        const res = await handleChatConfirm(req, env, user);
        touchScheduler();
        return res;
      }
      if (path === "/api/push/key" && req.method === "GET") return handlePushKey(env);
      if (path === "/api/push/subscribe") {
        const res = await handlePushSubscribe(req, env, user);
        touchScheduler();
        return res;
      }
      if (path === "/api/sync") {
        const res = await handleSync(req, env, user.id);
        if (req.method === "POST") touchScheduler();
        return res;
      }
      if (path === "/api/undo" && req.method === "POST") {
        const undone = await performUndo(env.DB, user.id);
        if (!undone) return json({ undone: null });
        const tasks = await listTasks(env.DB, user.id);
        touchScheduler();
        return json({ undone, tasks });
      }
      return error(404, "not_found");
    }

    // Everything else: static assets (SPA).
    return env.ASSETS.fetch(req);
}

// The Durable Object class must be exported from the Worker's main
// module for the REMINDER_SCHEDULER binding to resolve.
export { ReminderScheduler } from "./scheduler";

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Security headers go on every response, assets included — this
    // is why the deployed assets config runs the worker first for all
    // paths (see docs/DESIGN.md §12.5).
    return withSecurityHeaders(await routeRequest(req, env, ctx));
  },

  // Cron fallback (no schedule is registered — the account's free
  // cron budget is used by other services): if a slot is ever freed
  // and the schedule registered, this runs the same claim-guarded
  // fallback pass as the piggyback election. The primary path is the
  // ReminderScheduler alarm.
  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(runReminders(env));
  },
};
