// Minimal D1-compatible adapter over node:sqlite (in-memory), used to
// integration-test the Worker data layer (tasks service, sync, undo)
// with the real migration files. Implements only the surface the code
// uses: prepare/bind/run/all/first and batch.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface Stmt {
  sql: string;
  params: unknown[];
  bind: (...params: unknown[]) => Stmt;
  run: () => Promise<{ success: boolean; meta: Record<string, unknown> }>;
  all: <T>() => Promise<{ results: T[] }>;
  first: <T>() => Promise<T | null>;
}

export interface FakeD1 {
  prepare: (sql: string) => Stmt;
  batch: (stmts: Stmt[]) => Promise<unknown[]>;
}

function splitStatements(sql: string): string[] {
  const lines = sql.split("\n").filter((ln) => !ln.trim().startsWith("--"));
  return lines
    .join("\n")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createFakeD1(): FakeD1 {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of ["0001_init.sql", "0002_expansion.sql", "0003_reminder_deliveries.sql"]) {
    const sql = readFileSync(join(process.cwd(), "migrations", file), "utf-8");
    for (const stmt of splitStatements(sql)) db.exec(stmt);
  }

  function prepare(sql: string): Stmt {
    const stmt: Stmt = {
      sql,
      params: [],
      bind(...params: unknown[]) {
        stmt.params = params;
        return stmt;
      },
      async run() {
        const info = db.prepare(sql).run(...(stmt.params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      async all<T>() {
        const rows = db.prepare(sql).all(...(stmt.params as never[])) as T[];
        return { results: rows };
      },
      async first<T>() {
        const row = db.prepare(sql).get(...(stmt.params as never[])) as T | undefined;
        return row ?? null;
      },
    };
    return stmt;
  }

  return {
    prepare,
    async batch(stmts: Stmt[]) {
      const out: unknown[] = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

export async function seedUser(db: FakeD1, id = "user-1"): Promise<void> {
  const ts = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO users (id, google_sub, email, name, picture, locale, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'Test User', NULL, 'en', ?4, ?4)`,
    )
    .bind(id, `sub-${id}`, `${id}@example.com`, ts)
    .run();
}

export function asD1(db: FakeD1): D1Database {
  return db as unknown as D1Database;
}
