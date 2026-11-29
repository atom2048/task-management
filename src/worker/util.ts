// Shared Worker utilities: JSON responses, ids, CSRF, counters.

import type { AiBindingLike } from "./ai";

/** Structural view of the ReminderScheduler stub (RPC surface). */
export interface SchedulerStubLike {
  reschedule(): Promise<void>;
  destroy(): Promise<void>;
}

/** Structural view of the ReminderScheduler DO namespace binding. */
export interface SchedulerNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): SchedulerStubLike;
}

export interface Env {
  DB: D1Database;
  AI?: AiBindingLike;
  ASSETS: Fetcher;
  REMINDER_SCHEDULER?: SchedulerNamespaceLike;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  SESSION_SECRET: string;
  AI_MOCK?: string;
  VAPID_PRIVATE_JWK?: string;
  APP_VERSION?: string;
}

export function json(
  data: unknown,
  status = 200,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

export function error(status: number, code: string): Response {
  return json({ error: code }, status);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

/** CSRF defence for mutations: SameSite=Lax cookie + Origin/Referer check. */
export function csrfOk(req: Request): boolean {
  const origin = req.headers.get("Origin") ?? req.headers.get("Referer");
  if (!origin) return true; // non-browser clients; cookie auth still required
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ usage counters

export async function bumpCounter(
  db: D1Database,
  scope: string,
  subject: string,
  bucket: string,
  by = 1,
): Promise<number> {
  await db
    .prepare(
      `INSERT INTO usage_counters (scope, subject, bucket, count) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(scope, subject, bucket) DO UPDATE SET count = count + ?4`,
    )
    .bind(scope, subject, bucket, by)
    .run();
  const row = await db
    .prepare("SELECT count FROM usage_counters WHERE scope = ?1 AND subject = ?2 AND bucket = ?3")
    .bind(scope, subject, bucket)
    .first<{ count: number }>();
  return row?.count ?? by;
}

export async function getCounter(
  db: D1Database,
  scope: string,
  subject: string,
  bucket: string,
): Promise<number> {
  const row = await db
    .prepare("SELECT count FROM usage_counters WHERE scope = ?1 AND subject = ?2 AND bucket = ?3")
    .bind(scope, subject, bucket)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

export function dayBucket(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export function minuteBucket(d = new Date()): string {
  return String(Math.floor(d.getTime() / 60000));
}

// ---------------------------------------------------------- security headers

/**
 * Security headers applied to EVERY response (HTML, API, redirects).
 * This is why the worker runs first for all paths: with Direct Upload,
 * an uploaded `_headers` file is not honored, so the worker is the
 * enforcement point (same conclusion as Yunedia Tools' Phase Q3 audit).
 *
 * CSP notes: scripts are same-origin files only (no inline scripts
 * exist in the app); styles ship as files (dynamic element styles are
 * set via CSSOM, which CSP does not govern); images are same-origin
 * plus data: (icons); connect is same-origin (push delivery is
 * server-side); framing is fully denied.
 */
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

export function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
