import { beforeEach, describe, expect, it } from "vitest";
import { createFakeD1, type FakeD1 } from "./helpers/fake-d1";
import worker from "../src/worker/index";
import { sha256Hex, signValue } from "../src/shared/session";
import { newId, nowIso, type Env } from "../src/worker/util";

const SECRET = "test-session-secret-0123456789abcdef";

function makeEnv(db: FakeD1): Env {
  return {
    DB: db as unknown as Env["DB"],
    ASSETS: {
      fetch: async () =>
        new Response("<!doctype html><title>app</title>", {
          headers: { "Content-Type": "text/html" },
        }),
    } as unknown as Env["ASSETS"],
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    SESSION_SECRET: SECRET,
    AI_MOCK: "1",
  };
}

async function authedUser(db: FakeD1): Promise<{ userId: string; cookie: string }> {
  const userId = newId();
  const now = nowIso();
  await db
    .prepare(
      "INSERT INTO users (id, google_sub, email, name, picture, locale, created_at, updated_at) VALUES (?1, 'sub', 'a@example.com', 'A', NULL, 'en', ?2, ?2)",
    )
    .bind(userId, now)
    .run();
  const raw = "raw-session-token";
  // The sessions table stores the token's SHA-256 as its primary key.
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(await sha256Hex(raw), userId, now, "2999-01-01T00:00:00.000Z")
    .run();
  const signed = await signValue(raw, SECRET);
  return { userId, cookie: `tm_session=${signed}` };
}

function req(
  path: string,
  init: RequestInit & { cookie?: string } = {},
): Request {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  return new Request(`https://task-management.yunedia.com${path}`, {
    ...init,
    headers,
  });
}

describe("security & cost guards", () => {
  let db: FakeD1;
  let env: Env;
  beforeEach(() => {
    db = createFakeD1();
    env = makeEnv(db);
  });

  it("attaches security headers to asset and API responses", async () => {
    const asset = await worker.fetch(req("/"), env);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
    expect(asset.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const api = await worker.fetch(req("/api/me"), env);
    expect(api.status).toBe(401);
    expect(api.headers.get("Strict-Transport-Security")).toContain("max-age=");
  });

  it("health endpoint is public and reports bindings", async () => {
    const res = await worker.fetch(req("/api/health"), env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; ai: boolean };
    expect(body.ok).toBe(true);
    expect(body.ai).toBe(false); // AI binding absent in this env
  });

  it("rejects cross-origin mutations (CSRF)", async () => {
    const { cookie } = await authedUser(db);
    const res = await worker.fetch(
      req("/api/tasks", {
        method: "POST",
        cookie,
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        },
        body: JSON.stringify({ title: "x" }),
      }),
      env,
    );
    expect(res.status).toBe(403);
  });

  it("rate limits chat per user per minute", async () => {
    const { cookie, userId } = await authedUser(db);
    const bucket = String(Math.floor(Date.now() / 60000));
    await db
      .prepare(
        "INSERT INTO usage_counters (scope, subject, bucket, count) VALUES ('rl-chat', ?1, ?2, 30)",
      )
      .bind(userId, bucket)
      .run();
    const res = await worker.fetch(
      req("/api/chat", {
        method: "POST",
        cookie,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "hello" }),
      }),
      env,
    );
    expect(res.status).toBe(429);
  });

  it("degrades to the fallback with a notice when the global AI cap is hit", async () => {
    const { cookie } = await authedUser(db);
    const day = new Date().toISOString().slice(0, 10);
    await db
      .prepare(
        "INSERT INTO usage_counters (scope, subject, bucket, count) VALUES ('ai', 'global', ?1, 800)",
      )
      .bind(day)
      .run();
    const res = await worker.fetch(
      req("/api/chat", {
        method: "POST",
        cookie,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Buy milk tomorrow" }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { engine: string; notice: string | null };
    expect(body.engine).toBe("fallback");
    expect(body.notice).toBe("ai_cap");
  });

  it("exports the user's data as a JSON download", async () => {
    const { cookie } = await authedUser(db);
    const create = await worker.fetch(
      req("/api/tasks", {
        method: "POST",
        cookie,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Export me" }),
      }),
      env,
    );
    expect(create.status).toBe(201);
    const res = await worker.fetch(req("/api/export", { cookie }), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
    const body = (await res.json()) as { tasks: { title: string }[] };
    expect(body.tasks.map((t) => t.title)).toContain("Export me");
  });

  it("deletes the account only with explicit confirmation and revokes access", async () => {
    const { cookie } = await authedUser(db);
    const noConfirm = await worker.fetch(
      req("/api/me", {
        method: "DELETE",
        cookie,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(noConfirm.status).toBe(400);
    const confirmed = await worker.fetch(
      req("/api/me", {
        method: "DELETE",
        cookie,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      }),
      env,
    );
    expect(confirmed.status).toBe(200);
    const after = await worker.fetch(req("/api/me", { cookie }), env);
    expect(after.status).toBe(401); // session row cascaded away
  });
});
