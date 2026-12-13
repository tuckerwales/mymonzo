import type { MonzoClient } from "../monzo/client.js";
import type { AppConfig } from "../config.js";
import type { Transaction, WebhookEvent } from "../monzo/types.js";

export interface Logger {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

export interface HandlerContext {
  monzo: MonzoClient;
  config: AppConfig;
  log: Logger;
}

export interface TransactionHandler {
  name: string;
  handle(tx: Transaction, ctx: HandlerContext): Promise<void> | void;
}

export interface EventHandler {
  name: string;
  /** Event type to subscribe to, e.g. "transaction.created", or "*" for every event. */
  type: string;
  handle(event: WebhookEvent, ctx: HandlerContext): Promise<void> | void;
}
