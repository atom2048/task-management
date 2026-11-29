import { beforeEach, describe, expect, it } from "vitest";
import { handleSync } from "../src/worker/sync";
import type { Env } from "../src/worker/util";
import { asD1, createFakeD1, seedUser, type FakeD1 } from "./helpers/fake-d1";

const USER = "user-1";
const TASK_ID = "11111111-1111-4111-8111-111111111111";

let fake: FakeD1;
let env: Env;

function post(ops: unknown[]): Promise<Response> {
  const req = new Request("https://example.com/api/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ops, timezone: "Asia/Tokyo" }),
  });
  return handleSync(req, env, USER);
}

function get(since: string): Promise<Response> {
  const req = new Request(`https://example.com/api/sync?since=${encodeURIComponent(since)}`);
  return handleSync(req, env, USER);
}

const upsertOp = (key: string, updatedAt: string, title = "Buy milk") => ({
  key,
  type: "task.upsert",
  updatedAt,
  task: {
    id: TASK_ID,
    title,
    notes: null,
    dueAt: null,
    dueHasTime: true,
    priority: "none",
    category: "shopping",
    done: false,
    parentId: null,
    recurrence: null,
    seriesId: null,
    tagIds: [],
    remindAt: null,
    createdAt: updatedAt,
  },
});

beforeEach(async () => {
  fake = createFakeD1();
  await seedUser(fake, USER);
  env = { DB: asD1(fake) } as Env;
});

describe("sync push", () => {
  it("applies an upsert and returns the stored task", async () => {
    const res = await post([upsertOp("k1", "2026-11-29T00:00:00.000Z")]);
    const body = (await res.json()) as { results: Array<{ status: string; task?: { title: string } }> };
    expect(body.results[0]?.status).toBe("applied");
    expect(body.results[0]?.task?.title).toBe("Buy milk");
  });

  it("replays a duplicate idempotency key without re-applying", async () => {
    await post([upsertOp("k1", "2026-11-29T00:00:00.000Z", "First")]);
    const res = await post([upsertOp("k1", "2026-11-29T01:00:00.000Z", "Second")]);
    const body = (await res.json()) as { results: Array<{ status: string }> };
    expect(body.results[0]?.status).toBe("duplicate");
    const pull = await get("");
    const data = (await pull.json()) as { tasks: Array<{ title: string }> };
    expect(data.tasks).toHaveLength(1);
    expect(data.tasks[0]?.title).toBe("First");
  });

  it("last-write-wins: an older upsert is superseded", async () => {
    await post([upsertOp("k1", "2026-11-29T02:00:00.000Z", "Newer")]);
    const res = await post([upsertOp("k2", "2026-11-29T01:00:00.000Z", "Older")]);
    const body = (await res.json()) as { results: Array<{ status: string; task?: { title: string } }> };
    expect(body.results[0]?.status).toBe("superseded");
    expect(body.results[0]?.task?.title).toBe("Newer");
  });

  it("delete creates a tombstone that travels through pull", async () => {
    await post([upsertOp("k1", "2026-11-29T00:00:00.000Z")]);
    const res = await post([
      { key: "k2", type: "task.delete", id: TASK_ID, updatedAt: "2026-11-29T03:00:00.000Z" },
    ]);
    const body = (await res.json()) as { results: Array<{ status: string; task?: { deletedAt: string | null } }> };
    expect(body.results[0]?.status).toBe("applied");
    expect(body.results[0]?.task?.deletedAt).not.toBeNull();
    const pull = await get("2026-11-29T02:00:00.000Z");
    const data = (await pull.json()) as { tasks: Array<{ deletedAt: string | null }> };
    expect(data.tasks).toHaveLength(1);
    expect(data.tasks[0]?.deletedAt).not.toBeNull();
  });

  it("rejects ops without a valid task id", async () => {
    const res = await post([{ key: "k9", type: "task.upsert", task: { title: "x" } }]);
    const body = (await res.json()) as { results: Array<{ status: string }> };
    expect(body.results[0]?.status).toBe("rejected");
  });
});
