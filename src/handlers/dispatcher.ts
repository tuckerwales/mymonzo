import type { Transaction, WebhookEvent } from "../monzo/types.js";
import type { EventHandler, HandlerContext, TransactionHandler } from "./types.js";

/** Remembers the most recently seen keys, so redelivered webhooks are processed once. */
export class RecentSet {
  private readonly keys = new Set<string>();
  constructor(private readonly capacity = 1000) {}

  /** Returns true if the key was newly added, false if it was already present. */
  add(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    if (this.keys.size > this.capacity) {
      const oldest = this.keys.values().next().value;
      if (oldest !== undefined) this.keys.delete(oldest);
    }
    return true;
  }
}

export interface DispatchResult {
  status: "handled" | "duplicate" | "ignored";
  failures: Array<{ handler: string; error: unknown }>;
}

/**
 * Routes webhook events to handlers. Handlers run independently: one failing does not stop
 * the others. Events are deduplicated by type + data.id.
 */
export class WebhookDispatcher {
  private readonly txHandlers: TransactionHandler[] = [];
  private readonly eventHandlers: EventHandler[] = [];
  private readonly seen: RecentSet;

  constructor(private readonly ctx: HandlerContext, opts: { dedupeCapacity?: number } = {}) {
    this.seen = new RecentSet(opts.dedupeCapacity);
  }

  onTransaction(...handlers: TransactionHandler[]): this {
    this.txHandlers.push(...handlers);
    return this;
  }

  on(...handlers: EventHandler[]): this {
    this.eventHandlers.push(...handlers);
    return this;
  }

  async dispatch(event: WebhookEvent): Promise<DispatchResult> {
    const failures: DispatchResult["failures"] = [];
    const id = (event.data as { id?: unknown } | null)?.id;
    if (typeof id === "string" && !this.seen.add(`${event.type}:${id}`)) {
      return { status: "duplicate", failures };
    }

    const accountFilter = this.ctx.config.accountIds;
    const accountId = (event.data as { account_id?: unknown } | null)?.account_id;
    if (accountFilter && typeof accountId === "string" && !accountFilter.includes(accountId)) {
      return { status: "ignored", failures };
    }

    const jobs: Array<{ name: string; run: () => unknown }> = [];
    for (const h of this.eventHandlers) {
      if (h.type === "*" || h.type === event.type) jobs.push({ name: h.name, run: () => h.handle(event, this.ctx) });
    }
    if (event.type === "transaction.created") {
      const tx = event.data as Transaction;
      for (const h of this.txHandlers) jobs.push({ name: h.name, run: () => h.handle(tx, this.ctx) });
    }
    if (jobs.length === 0) return { status: "ignored", failures };

    await Promise.all(
      jobs.map(async (job) => {
        try {
          await job.run();
        } catch (error) {
          failures.push({ handler: job.name, error });
          this.ctx.log.error("webhook handler failed", {
            handler: job.name,
            event: event.type,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
    return { status: "handled", failures };
  }
}
