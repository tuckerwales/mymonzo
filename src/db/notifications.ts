import { EventEmitter } from "node:events";
import type { Logger } from "../handlers/types.js";
import { TRANSACTIONS_CHANNEL } from "./migrations.js";
import type { Pool, PoolClient } from "./pool.js";

/**
 * Holds one LISTEN connection on the transactions channel and fans each NOTIFY out to any number
 * of subscribers (e.g. browser tabs), reconnecting if the connection drops.
 */
export class NotificationHub {
  private readonly emitter = new EventEmitter().setMaxListeners(0);
  private client: PoolClient | undefined;
  private connecting: Promise<void> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly pool: Pool, private readonly log: Logger) {}

  /** Subscribe to transaction events; returns an unsubscribe function. */
  subscribe(listener: (payload: unknown) => void): () => void {
    this.emitter.on("transaction", listener);
    void this.ensureConnected();
    return () => this.emitter.off("transaction", listener);
  }

  private ensureConnected(): Promise<void> {
    if (this.client || this.closed) return Promise.resolve();
    this.connecting ??= (async () => {
      try {
        const client = await this.pool.connect();
        client.on("notification", (msg) => {
          if (msg.channel !== TRANSACTIONS_CHANNEL || !msg.payload) return;
          try {
            this.emitter.emit("transaction", JSON.parse(msg.payload));
          } catch {
            // ignore malformed payloads
          }
        });
        client.on("error", (err) => {
          this.log.warn("notification connection lost", { error: err.message });
          client.release(err);
          this.client = undefined;
          this.scheduleReconnect();
        });
        await client.query(`LISTEN ${TRANSACTIONS_CHANNEL}`);
        this.client = client;
      } catch (err) {
        this.log.warn("could not listen for notifications", { error: err instanceof Error ? err.message : String(err) });
        this.scheduleReconnect();
      } finally {
        this.connecting = undefined;
      }
    })();
    return this.connecting;
  }

  private scheduleReconnect() {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.ensureConnected();
    }, 5000);
    this.retry.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    await this.connecting;
    if (this.client) {
      await this.client.query(`UNLISTEN ${TRANSACTIONS_CHANNEL}`).catch(() => {});
      this.client.release();
      this.client = undefined;
    }
  }
}
