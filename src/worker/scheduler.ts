// ReminderScheduler: one Durable Object per user (idFromName(userId))
// whose only state is a single Alarm set to the user's next reminder
// wake time, derived from D1 — the source of truth — on every
// reschedule. All logic lives in reminders-core.ts so it is testable
// without the DO runtime; this class is a thin adapter.
//
// The alarm handler is idempotent by construction (delivery claims in
// D1), which the platform's at-least-once alarm semantics require.

import { DurableObject } from "cloudflare:workers";
import { deliverDueReminders, syncSchedulerAlarm } from "./reminders-core";
import type { Env } from "./util";

export class ReminderScheduler extends DurableObject<Env> {
  private get userId(): string {
    return this.ctx.id.name ?? "";
  }

  /** Re-derive the alarm from D1 (create / update / cancel). */
  async reschedule(): Promise<void> {
    await syncSchedulerAlarm(this.ctx.storage, this.env.DB, this.userId);
  }

  async alarm(): Promise<void> {
    // Deliver everything due for this user, then re-derive the next
    // alarm from D1. If more due items remain than one pass handles,
    // the next wake computes to a past instant and the alarm refires
    // immediately, draining the backlog in bounded batches.
    await deliverDueReminders(this.env, this.userId);
    await syncSchedulerAlarm(this.ctx.storage, this.env.DB, this.userId);
  }

  /** Account deletion: drop the alarm and any stored state. */
  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
