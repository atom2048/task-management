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
import { localToUtcIso } from "../shared/datetime";
import type { ChatMessage, PublicUser, Task, TaskDraft } from "../shared/types";
import { buildGoogleAuthUrl, exchangeCode, fetchProfile } from "./oauth";
import { extractTasks, type AiBindingLike } from "./ai";

export interface Env {
  DB: D1Database;
  AI?: AiBindingLike;
  ASSETS: Fetcher;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  AI_MOCK?: string;
}

const SESSION_COOKIE = "tm_session";
const OAUTH_COOKIE = "tm_oauth";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

// ---------------------------------------------------------------- utilities

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

function error(status: number, code: string): Response {
  return json({ error: code }, status);
}

function nowIso(): string {
  return new Date().toISOString();
}

function newId(): string {
  return crypto.randomUUID();
}

interface UserRow {
  id: string;
  google_sub: string;
  email: string;
  name: string;
  picture: string | null;
  locale: string;
}

interface TaskRow {
  id: string;
  user_id: string;
  title: string;
  notes: string | null;
  due_at: string | null;
  priority: string;
  category: string;
  done: number;
  source: string;
  created_at: string;
  updated_at: string;
}

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    notes: r.notes,
    dueAt: r.due_at,
    priority: r.priority as Task["priority"],
    category: r.category as Task["category"],
    done: r.done === 1,
    source: r.source as Task["source"],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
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

/** CSRF defence for mutations: SameSite=Lax cookie + Origin/Referer check. */
function csrfOk(req: Request): boolean {
  const origin = req.headers.get("Origin") ?? req.headers.get("Referer");
  if (!origin) return true; // non-browser clients; cookie auth still required
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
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

async function insertTask(
  env: Env,
  userId: string,
  draft: TaskDraft,
  source: "chat" | "manual",
  timeZone: string,
): Promise<Task> {
  const id = newId();
  const ts = nowIso();
  const dueAt = draft.dueLocal ? localToUtcIso(draft.dueLocal, timeZone) : null;
  await env.DB.prepare(
    `INSERT INTO tasks (id, user_id, title, notes, due_at, priority, category, done, source, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?9)`,
  )
    .bind(id, userId, draft.title, draft.notes ?? null, dueAt, draft.priority, draft.category, source, ts)
    .run();
  const row = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?1")
    .bind(id)
    .first<TaskRow>();
  return toTask(row as TaskRow);
}

async function handleTasks(req: Request, env: Env, user: UserRow): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const q = (url.searchParams.get("q") ?? "").trim();
    const stmt = q
      ? env.DB.prepare(
          `SELECT * FROM tasks WHERE user_id = ?1 AND (title LIKE ?2 OR notes LIKE ?2 OR category LIKE ?2)
           ORDER BY done ASC, (due_at IS NULL) ASC, due_at ASC, created_at DESC LIMIT 500`,
        ).bind(user.id, `%${q}%`)
      : env.DB.prepare(
          `SELECT * FROM tasks WHERE user_id = ?1
           ORDER BY done ASC, (due_at IS NULL) ASC, due_at ASC, created_at DESC LIMIT 500`,
        ).bind(user.id);
    const { results } = await stmt.all<TaskRow>();
    return json({ tasks: results.map(toTask) });
  }
  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.title !== "string" || !body.title.trim()) {
      return error(400, "title_required");
    }
    const timeZone = typeof body.timezone === "string" ? body.timezone : "UTC";
    const draft: TaskDraft = {
      title: body.title.trim().slice(0, 200),
      notes: typeof body.notes === "string" ? body.notes.slice(0, 1000) : null,
      dueLocal: typeof body.dueLocal === "string" ? body.dueLocal : null,
      priority: (["high", "medium", "low", "none"].includes(body.priority as string)
        ? body.priority
        : "none") as TaskDraft["priority"],
      category: ([
        "work", "personal", "shopping", "health", "finance", "study", "other",
      ].includes(body.category as string)
        ? body.category
        : "other") as TaskDraft["category"],
    };
    const task = await insertTask(env, user.id, draft, "manual", timeZone);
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
  const existing = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?1 AND user_id = ?2")
    .bind(id, user.id)
    .first<TaskRow>();
  if (!existing) return error(404, "task_not_found");
  if (req.method === "DELETE") {
    await env.DB.prepare("DELETE FROM tasks WHERE id = ?1").bind(id).run();
    return json({ ok: true });
  }
  if (req.method === "PATCH") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return error(400, "invalid_body");
    const timeZone = typeof body.timezone === "string" ? body.timezone : "UTC";
    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim().slice(0, 200)
        : existing.title;
    const notes =
      body.notes === null
        ? null
        : typeof body.notes === "string"
          ? body.notes.slice(0, 1000)
          : existing.notes;
    let dueAt = existing.due_at;
    if (body.dueLocal === null) dueAt = null;
    else if (typeof body.dueLocal === "string") dueAt = localToUtcIso(body.dueLocal, timeZone);
    const priority = (["high", "medium", "low", "none"].includes(body.priority as string)
      ? body.priority
      : existing.priority) as string;
    const category = ([
      "work", "personal", "shopping", "health", "finance", "study", "other",
    ].includes(body.category as string)
      ? body.category
      : existing.category) as string;
    const done = typeof body.done === "boolean" ? (body.done ? 1 : 0) : existing.done;
    await env.DB.prepare(
      `UPDATE tasks SET title = ?1, notes = ?2, due_at = ?3, priority = ?4, category = ?5,
       done = ?6, updated_at = ?7 WHERE id = ?8`,
    )
      .bind(title, notes, dueAt, priority, category, done, nowIso(), id)
      .run();
    const row = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?1")
      .bind(id)
      .first<TaskRow>();
    return json({ task: toTask(row as TaskRow) });
  }
  return error(405, "method_not_allowed");
}

async function handleChat(req: Request, env: Env, user: UserRow): Promise<Response> {
  if (req.method === "GET") {
    interface ChatRow {
      id: string;
      user_id: string;
      role: "user" | "assistant";
      content: string;
      created_at: string;
    }
    const { results } = await env.DB.prepare(
      "SELECT * FROM chat_messages WHERE user_id = ?1 ORDER BY created_at ASC LIMIT 200",
    )
      .bind(user.id)
      .all<ChatRow>();
    const messages: ChatMessage[] = results.map((r) => ({
      id: r.id,
      userId: r.user_id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
    }));
    return json({ messages });
  }
  if (req.method !== "POST") return error(405, "method_not_allowed");
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) return error(400, "message_required");
  if (message.length > 4000) return error(400, "message_too_long");
  const timeZone = typeof body?.timezone === "string" ? body.timezone : "UTC";
  const locale = typeof body?.locale === "string" ? body.locale : user.locale;

  const result = await extractTasks({
    ai: env.AI,
    mock: env.AI_MOCK === "1",
    message,
    now: new Date(),
    timeZone,
    locale,
  });

  const created: Task[] = [];
  for (const draft of result.tasks) {
    created.push(await insertTask(env, user.id, draft, "chat", timeZone));
  }

  const ts = nowIso();
  const assistantText =
    result.reply ||
    (created.length > 0
      ? `Added ${created.length} task${created.length > 1 ? "s" : ""}: ${created
          .map((t) => t.title)
          .join(", ")}`
      : "I couldn't find a task in that message.");
  const stmts = [
    env.DB.prepare(
      "INSERT INTO chat_messages (id, user_id, role, content, created_at) VALUES (?1, ?2, 'user', ?3, ?4)",
    ).bind(newId(), user.id, message, ts),
    env.DB.prepare(
      "INSERT INTO chat_messages (id, user_id, role, content, created_at) VALUES (?1, ?2, 'assistant', ?3, ?4)",
    ).bind(newId(), user.id, assistantText, ts),
  ];
  await env.DB.batch(stmts);

  return json({
    tasks: created,
    reply: assistantText,
    engine: result.engine,
  });
}

// -------------------------------------------------------------------- entry

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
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
      const user = await currentUser(req, env);
      if (!user) return error(401, "unauthorized");
      if (req.method !== "GET" && !csrfOk(req)) return error(403, "csrf_failed");

      if (path === "/api/me" && req.method === "GET") return json({ user: toPublicUser(user) });
      if (path === "/api/me" && req.method === "PATCH") {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        const locale = typeof body?.locale === "string" ? body.locale.slice(0, 16) : user.locale;
        await env.DB.prepare("UPDATE users SET locale = ?1, updated_at = ?2 WHERE id = ?3")
          .bind(locale, nowIso(), user.id)
          .run();
        return json({ user: toPublicUser({ ...user, locale }) });
      }
      if (path === "/api/tasks") return handleTasks(req, env, user);
      const m = /^\/api\/tasks\/([0-9a-f-]{36})$/.exec(path);
      if (m) return handleTaskById(req, env, user, m[1] as string);
      if (path === "/api/chat") return handleChat(req, env, user);
      return error(404, "not_found");
    }

    // Everything else: static assets (SPA).
    return env.ASSETS.fetch(req);
  },
};
