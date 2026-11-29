import { beforeEach, describe, expect, it } from "vitest";
import { handleChat, handleChatConfirm } from "../src/worker/chat";
import { listTasks } from "../src/worker/tasks";
import type { Env } from "../src/worker/util";
import { asD1, createFakeD1, seedUser, type FakeD1 } from "./helpers/fake-d1";

const USER = { id: "user-1", locale: "en" };
let fake: FakeD1;
let env: Env;
let db: D1Database;

interface ChatBody {
  tasks: Array<{ id: string; title: string; done: boolean; dueAt: string | null }>;
  reply: string;
  replyKey: string | null;
  pending: { id: string; text: string } | null;
  engine: string;
}

async function chat(message: string, locale = "en"): Promise<ChatBody> {
  const req = new Request("https://example.com/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, timezone: "Asia/Tokyo", locale }),
  });
  const res = await handleChat(req, env, { ...USER, locale });
  return (await res.json()) as ChatBody;
}

async function confirm(id: string, ok: boolean): Promise<ChatBody> {
  const req = new Request("https://example.com/api/chat/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, ok, timezone: "Asia/Tokyo", locale: "en" }),
  });
  const res = await handleChatConfirm(req, env, USER);
  return (await res.json()) as ChatBody;
}

beforeEach(async () => {
  fake = createFakeD1();
  db = asD1(fake);
  await seedUser(fake, USER.id);
  env = { DB: db, AI_MOCK: "1" } as unknown as Env;
});

describe("conversational chat (fallback engine)", () => {
  it("creates a task from natural language", async () => {
    const body = await chat("Buy milk tomorrow");
    expect(body.engine).toBe("fallback");
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0]?.title).toBe("Buy milk");
    expect(body.replyKey).toBe("srv.addedOne");
  });

  it("does not create duplicates", async () => {
    await chat("Buy milk tomorrow");
    const second = await chat("Buy milk tomorrow");
    expect(second.tasks).toHaveLength(0);
    expect(second.reply).toContain("already existed");
    const all = await listTasks(db, USER.id);
    expect(all).toHaveLength(1);
  });

  it("completes a task by name", async () => {
    await chat("Buy milk tomorrow");
    const body = await chat("mark Buy milk as done");
    expect(body.replyKey).toBe("srv.completed");
    const all = await listTasks(db, USER.id);
    expect(all[0]?.done).toBe(true);
  });

  it("requires confirmation before deleting, then deletes on confirm", async () => {
    await chat("Buy milk tomorrow");
    const ask = await chat("delete Buy milk");
    expect(ask.pending).not.toBeNull();
    let all = await listTasks(db, USER.id);
    expect(all).toHaveLength(1); // not yet deleted
    const done = await confirm(ask.pending?.id as string, true);
    expect(done.replyKey).toBe("srv.deleted");
    all = await listTasks(db, USER.id);
    expect(all).toHaveLength(0);
  });

  it("cancelling a confirmation leaves data untouched", async () => {
    await chat("Buy milk tomorrow");
    const ask = await chat("delete Buy milk");
    const cancelled = await confirm(ask.pending?.id as string, false);
    expect(cancelled.replyKey).toBe("srv.actionCancelled");
    const all = await listTasks(db, USER.id);
    expect(all).toHaveLength(1);
  });

  it("undo reverts the last create", async () => {
    await chat("Buy milk tomorrow");
    const body = await chat("undo");
    expect(body.replyKey).toBe("srv.undone");
    const all = await listTasks(db, USER.id);
    expect(all).toHaveLength(0);
  });

  it("answers today's agenda", async () => {
    await chat("Dentist today at 3pm");
    const body = await chat("what do I have today?");
    expect(body.tasks.length).toBeGreaterThan(0);
    expect(body.reply).toContain("Dentist");
  });

  it("postpones a task to tomorrow", async () => {
    await chat("Buy milk");
    const before = await listTasks(db, USER.id);
    expect(before[0]?.dueAt).toBeNull();
    const body = await chat("postpone Buy milk to tomorrow");
    expect(body.replyKey).toBe("srv.postponed");
    const after = await listTasks(db, USER.id);
    expect(after[0]?.dueAt).not.toBeNull();
  });

  it("works in Japanese end to end", async () => {
    const created = await chat("明日レポート提出", "ja");
    expect(created.tasks).toHaveLength(1);
    const done = await chat("レポートを完了にして", "ja");
    expect(done.replyKey).toBe("srv.completed");
    expect(done.reply).toContain("完了");
  });
});
