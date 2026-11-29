import { createECDH, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64urlEncode } from "../src/shared/pushcrypto";
import { runReminders } from "../src/worker/push";
import {
  claimDelivery,
  deliverDueReminders,
  nextWakeTime,
  retryDelayMs,
  syncSchedulerAlarm,
  touchReminderScheduler,
  MAX_ATTEMPTS,
  type AlarmStorage,
} from "../src/worker/reminders-core";
import { ReminderScheduler } from "../src/worker/scheduler";
import type { Env } from "../src/worker/util";
import { asD1, createFakeD1, seedUser, type FakeD1 } from "./helpers/fake-d1";

const USER = "user-1";
const iso = (ms: number) => new Date(ms).toISOString();

let fake: FakeD1;
let env: Env;
let fetchCalls: string[];

function vapidJwk(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return JSON.stringify(privateKey.export({ format: "jwk" }));
}

async function addReminder(opts: {
  remindAt: string;
  title?: string;
  taskDeleted?: boolean;
  userId?: string;
}): Promise<{ taskId: string; reminderId: string }> {
  const taskId = randomUUID();
  const reminderId = randomUUID();
  const now = iso(Date.now());
  await fake
    .prepare("INSERT INTO tasks (id, user_id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)")
    .bind(taskId, opts.userId ?? USER, opts.title ?? "Buy milk", now)
    .run();
  if (opts.taskDeleted) {
    await fake.prepare("UPDATE tasks SET deleted_at = ?1 WHERE id = ?2").bind(now, taskId).run();
  }
  await fake
    .prepare("INSERT INTO reminders (id, task_id, user_id, remind_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(reminderId, taskId, opts.userId ?? USER, opts.remindAt, now)
    .run();
  return { taskId, reminderId };
}

async function addSubscription(endpoint: string, userId = USER): Promise<void> {
  const ecdh = createECDH("prime256v1");
  const pub = ecdh.generateKeys();
  await fake
    .prepare(
      "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
    .bind(
      randomUUID(),
      userId,
      endpoint,
      b64urlEncode(new Uint8Array(pub)),
      b64urlEncode(new Uint8Array(randomBytes(16))),
      iso(Date.now()),
    )
    .run();
}

function stubFetch(status: number): void {
  fetchCalls = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    fetchCalls.push(String(url));
    return new Response(null, { status });
  });
}

async function delivery(reminderId: string, scheduledAt: string) {
  return fake
    .prepare("SELECT * FROM reminder_deliveries WHERE reminder_id = ?1 AND scheduled_at = ?2")
    .bind(reminderId, scheduledAt)
    .first<Record<string, unknown>>();
}

async function reminderRow(reminderId: string) {
  return fake
    .prepare("SELECT * FROM reminders WHERE id = ?1")
    .bind(reminderId)
    .first<Record<string, unknown>>();
}

class FakeAlarmStorage implements AlarmStorage {
  alarm: number | null = null;
  setCalls = 0;
  deleteCalls = 0;
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(t: number): Promise<void> {
    this.setCalls++;
    this.alarm = t;
  }
  async deleteAlarm(): Promise<void> {
    this.deleteCalls++;
    this.alarm = null;
  }
}

beforeEach(async () => {
  fake = createFakeD1();
  await seedUser(fake, USER);
  env = { DB: asD1(fake), VAPID_PRIVATE_JWK: vapidJwk() } as unknown as Env;
  fetchCalls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("retryDelayMs", () => {
  it("follows the backoff ladder and caps at the last step", () => {
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(300_000);
    expect(retryDelayMs(3)).toBe(900_000);
    expect(retryDelayMs(4)).toBe(3_600_000);
    expect(retryDelayMs(5)).toBe(14_400_000);
    expect(retryDelayMs(9)).toBe(14_400_000);
  });
});

describe("nextWakeTime", () => {
  it("is null when nothing is pending", async () => {
    expect(await nextWakeTime(asD1(fake), USER)).toBeNull();
  });

  it("returns the earliest unsent reminder, ignoring sent and deleted-task ones", async () => {
    const soon = iso(Date.now() + 60_000);
    const later = iso(Date.now() + 3_600_000);
    await addReminder({ remindAt: later });
    const first = await addReminder({ remindAt: soon });
    const gone = await addReminder({ remindAt: iso(Date.now() + 30_000), taskDeleted: true });
    void gone;
    const sent = await addReminder({ remindAt: iso(Date.now() + 10_000) });
    await fake.prepare("UPDATE reminders SET sent_at = ?1 WHERE id = ?2").bind(iso(Date.now()), sent.reminderId).run();
    expect(await nextWakeTime(asD1(fake), USER)).toBe(soon);
    void first;
  });

  it("uses the retry time, not the past remind_at, for a retrying delivery", async () => {
    const { reminderId, taskId } = await addReminder({ remindAt: iso(Date.now() - 60_000) });
    void taskId;
    const retryAt = iso(Date.now() + 900_000);
    await fake
      .prepare(
        `INSERT INTO reminder_deliveries (reminder_id, scheduled_at, user_id, status, attempts, next_retry_at, updated_at)
         VALUES (?1, ?2, ?3, 'retry', 2, ?4, ?5)`,
      )
      .bind(reminderId, iso(Date.now() - 60_000), USER, retryAt, iso(Date.now()))
      .run();
    expect(await nextWakeTime(asD1(fake), USER)).toBe(retryAt);
  });
});

describe("claimDelivery", () => {
  it("grants the first claim and refuses a concurrent second claim", async () => {
    const at = iso(Date.now() - 1_000);
    const { reminderId } = await addReminder({ remindAt: at });
    const args = { reminderId, scheduledAt: at, userId: USER, now: iso(Date.now()) };
    expect(await claimDelivery(asD1(fake), args)).toBe(true);
    expect(await claimDelivery(asD1(fake), { ...args, now: iso(Date.now()) })).toBe(false);
  });

  it("takes over a stale 'sending' claim and increments attempts", async () => {
    const at = iso(Date.now() - 3_600_000);
    const { reminderId } = await addReminder({ remindAt: at });
    const t0 = Date.now() - 60_000; // claimed one minute ago
    const args = { reminderId, scheduledAt: at, userId: USER, now: iso(t0) };
    expect(await claimDelivery(asD1(fake), args)).toBe(true);
    // Claim is only a minute old (< 10 min stale window): refused.
    expect(await claimDelivery(asD1(fake), { ...args, now: iso(Date.now()) })).toBe(false);
    // Once the claim is older than the stale window, takeover succeeds.
    const later = iso(t0 + 601_000);
    expect(await claimDelivery(asD1(fake), { ...args, now: later })).toBe(true);
    const row = await delivery(reminderId, at);
    expect(row?.attempts).toBe(2);
  });

  it("refuses to claim a completed delivery", async () => {
    const at = iso(Date.now() - 1_000);
    const { reminderId } = await addReminder({ remindAt: at });
    await fake
      .prepare(
        `INSERT INTO reminder_deliveries (reminder_id, scheduled_at, user_id, status, attempts, sent_at, updated_at)
         VALUES (?1, ?2, ?3, 'sent', 1, ?4, ?4)`,
      )
      .bind(reminderId, at, USER, iso(Date.now()))
      .run();
    expect(
      await claimDelivery(asD1(fake), { reminderId, scheduledAt: at, userId: USER, now: iso(Date.now()) }),
    ).toBe(false);
  });
});

describe("deliverDueReminders", () => {
  it("sends once, records the delivery, and never double-sends", async () => {
    const at = iso(Date.now() - 5_000);
    const { reminderId } = await addReminder({ remindAt: at });
    await addSubscription("https://push.example.test/a");
    stubFetch(201);

    const first = await deliverDueReminders(env, USER);
    expect(first.processed).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    const row = await delivery(reminderId, at);
    expect(row?.status).toBe("sent");
    expect(row?.last_status).toBe(201);
    expect(row?.sent_at).toBeTruthy();
    expect((await reminderRow(reminderId))?.sent_at).toBeTruthy();

    const second = await deliverDueReminders(env, USER);
    expect(second.processed).toBe(0);
    expect(fetchCalls).toHaveLength(1);
  });

  it("records no_subscription and marks the reminder sent when there are no subscriptions", async () => {
    const at = iso(Date.now() - 5_000);
    const { reminderId } = await addReminder({ remindAt: at });
    stubFetch(201);
    const r = await deliverDueReminders(env, USER);
    expect(r.processed).toBe(1);
    expect(fetchCalls).toHaveLength(0);
    expect((await delivery(reminderId, at))?.status).toBe("no_subscription");
    expect((await reminderRow(reminderId))?.sent_at).toBeTruthy();
  });

  it("prunes a 410 subscription without retrying", async () => {
    const at = iso(Date.now() - 5_000);
    const { reminderId } = await addReminder({ remindAt: at });
    await addSubscription("https://push.example.test/gone");
    stubFetch(410);
    const r = await deliverDueReminders(env, USER);
    expect(r.processed).toBe(1);
    const { results } = await fake.prepare("SELECT * FROM push_subscriptions").all();
    expect(results).toHaveLength(0);
    const row = await delivery(reminderId, at);
    expect(row?.status).toBe("sent");
    expect(row?.last_status).toBe(410);
  });

  it("schedules a retry on a 500 and delivers when the retry comes due", async () => {
    const at = iso(Date.now() - 5_000);
    const { reminderId } = await addReminder({ remindAt: at });
    await addSubscription("https://push.example.test/flaky");
    stubFetch(500);

    const first = await deliverDueReminders(env, USER);
    expect(first.processed).toBe(1);
    let row = await delivery(reminderId, at);
    expect(row?.status).toBe("retry");
    expect(row?.next_retry_at).toBeTruthy();
    expect((await reminderRow(reminderId))?.sent_at).toBeNull();

    // Not yet due: a second pass must not send again.
    const early = await deliverDueReminders(env, USER);
    expect(early.processed).toBe(0);
    expect(fetchCalls).toHaveLength(1);

    // Make the retry due and let it succeed.
    await fake
      .prepare("UPDATE reminder_deliveries SET next_retry_at = ?1 WHERE reminder_id = ?2")
      .bind(iso(Date.now() - 1_000), reminderId)
      .run();
    stubFetch(201);
    const second = await deliverDueReminders(env, USER);
    expect(second.processed).toBe(1);
    row = await delivery(reminderId, at);
    expect(row?.status).toBe("sent");
    expect(row?.attempts).toBe(2);
    expect((await reminderRow(reminderId))?.sent_at).toBeTruthy();
  });

  it("gives up terminally after the maximum attempts", async () => {
    const at = iso(Date.now() - 5_000);
    const { reminderId } = await addReminder({ remindAt: at });
    await addSubscription("https://push.example.test/dead");
    // Seed a retry row one attempt short of the cap, already due.
    await fake
      .prepare(
        `INSERT INTO reminder_deliveries (reminder_id, scheduled_at, user_id, status, attempts, next_retry_at, updated_at)
         VALUES (?1, ?2, ?3, 'retry', ?4, ?5, ?5)`,
      )
      .bind(reminderId, at, USER, MAX_ATTEMPTS - 1, iso(Date.now() - 1_000))
      .run();
    stubFetch(500);
    const r = await deliverDueReminders(env, USER);
    expect(r.processed).toBe(1);
    const row = await delivery(reminderId, at);
    expect(row?.status).toBe("failed");
    expect(row?.attempts).toBe(MAX_ATTEMPTS);
    // Terminal failure still closes the reminder so the queue cannot spin.
    expect((await reminderRow(reminderId))?.sent_at).toBeTruthy();
  });
});

describe("syncSchedulerAlarm", () => {
  it("sets the alarm to the next reminder and does not re-set an unchanged alarm", async () => {
    const at = iso(Date.now() + 3_600_000);
    await addReminder({ remindAt: at });
    const storage = new FakeAlarmStorage();
    const stored = await syncSchedulerAlarm(storage, asD1(fake), USER);
    expect(storage.alarm).toBe(Date.parse(at));
    expect(stored).toBe(at);
    expect(storage.setCalls).toBe(1);
    await syncSchedulerAlarm(storage, asD1(fake), USER);
    expect(storage.setCalls).toBe(1); // unchanged: no extra billed write
    const state = await fake
      .prepare("SELECT * FROM scheduler_state WHERE user_id = ?1")
      .bind(USER)
      .first<Record<string, unknown>>();
    expect(state?.next_alarm_at).toBe(at);
  });

  it("deletes the alarm when the last pending reminder goes away", async () => {
    const at = iso(Date.now() + 3_600_000);
    const { reminderId } = await addReminder({ remindAt: at });
    const storage = new FakeAlarmStorage();
    await syncSchedulerAlarm(storage, asD1(fake), USER);
    expect(storage.alarm).not.toBeNull();
    await fake.prepare("UPDATE reminders SET sent_at = ?1 WHERE id = ?2").bind(iso(Date.now()), reminderId).run();
    const stored = await syncSchedulerAlarm(storage, asD1(fake), USER);
    expect(stored).toBeNull();
    expect(storage.alarm).toBeNull();
    expect(storage.deleteCalls).toBe(1);
  });

  it("caps a far-future alarm at 30 days and re-derives later", async () => {
    const far = iso(Date.now() + 90 * 24 * 3_600_000);
    await addReminder({ remindAt: far });
    const storage = new FakeAlarmStorage();
    const before = Date.now();
    await syncSchedulerAlarm(storage, asD1(fake), USER);
    expect(storage.alarm).not.toBeNull();
    expect(storage.alarm as number).toBeLessThanOrEqual(before + 30 * 24 * 3_600_000 + 5_000);
    expect(storage.alarm as number).toBeLessThan(Date.parse(far));
  });
});

describe("ReminderScheduler (DO adapter)", () => {
  it("reschedule() derives the alarm and alarm() delivers and clears it", async () => {
    const storage = new FakeAlarmStorage();
    const ctx = { id: { name: USER }, storage };
    const scheduler = new ReminderScheduler(ctx as never, env as never);

    const future = iso(Date.now() + 3_600_000);
    await addReminder({ remindAt: future });
    await scheduler.reschedule();
    expect(storage.alarm).toBe(Date.parse(future));

    // A due reminder + subscription: alarm() delivers it.
    const dueAt = iso(Date.now() - 5_000);
    const due = await addReminder({ remindAt: dueAt });
    await addSubscription("https://push.example.test/do");
    stubFetch(201);
    await scheduler.alarm();
    expect(fetchCalls).toHaveLength(1);
    expect((await delivery(due.reminderId, dueAt))?.status).toBe("sent");
  });

  it("destroy() clears alarm and storage", async () => {
    let deleteAlarmCalls = 0;
    let deletedAll = false;
    const storage = {
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {
        deleteAlarmCalls++;
      },
      deleteAll: async () => {
        deletedAll = true;
      },
    };
    const ctx = { id: { name: USER }, storage };
    const scheduler = new ReminderScheduler(ctx as never, env as never);
    await scheduler.destroy();
    expect(deleteAlarmCalls).toBe(1);
    expect(deletedAll).toBe(true);
  });
});

describe("touchReminderScheduler", () => {
  it("calls reschedule on the user's DO and is a no-op without the binding", async () => {
    const calls: string[] = [];
    const ns = {
      idFromName: (name: string) => ({ name }),
      get: (id: unknown) => ({
        reschedule: async () => {
          calls.push((id as { name: string }).name);
        },
        destroy: async () => {},
      }),
    };
    const withNs = { ...env, REMINDER_SCHEDULER: ns } as unknown as Env;
    await touchReminderScheduler(withNs, USER);
    expect(calls).toEqual([USER]);
    await expect(touchReminderScheduler(env, USER)).resolves.toBeUndefined();
  });
});

describe("runReminders (piggyback fallback gating)", () => {
  it("skips alarm-managed users and delivers for unmanaged ones", async () => {
    await seedUser(fake, "user-2");
    const at = iso(Date.now() - 5_000);
    await addReminder({ remindAt: at }); // USER: alarm-managed
    await addReminder({ remindAt: at, userId: "user-2" }); // unmanaged
    await fake
      .prepare("INSERT INTO scheduler_state (user_id, next_alarm_at, updated_at) VALUES (?1, ?2, ?3)")
      .bind(USER, at, iso(Date.now()))
      .run();
    stubFetch(201);
    const r = await runReminders(env);
    expect(r.processed).toBe(1); // only user-2 (no subscriptions -> no_subscription counts as processed)
    const mine = await fake
      .prepare("SELECT * FROM reminders WHERE user_id = ?1")
      .bind(USER)
      .first<Record<string, unknown>>();
    expect(mine?.sent_at).toBeNull(); // untouched: the DO owns it
  });
});
