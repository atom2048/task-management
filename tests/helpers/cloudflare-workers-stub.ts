// Test stub for the "cloudflare:workers" module (vitest alias).
// Provides just enough of the DurableObject base class for
// src/worker/scheduler.ts to load and be exercised in node.

export class DurableObject<Env = unknown> {
  protected ctx: unknown;
  protected env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
