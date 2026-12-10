import type { AppConfig } from "./config.js";
import { createPool, type Pool } from "./db/pool.js";
import { TransactionRepository } from "./db/repository.js";
import { SyncScheduler } from "./db/sync.js";
import { defaultTransactionHandlers } from "./handlers/builtin.js";
import { WebhookDispatcher } from "./handlers/dispatcher.js";
import { persistTransaction } from "./handlers/persist.js";
import type { EventHandler, Logger, TransactionHandler } from "./handlers/types.js";
import { MonzoClient } from "./monzo/client.js";
import { createWebhookServer, verifyViaApi } from "./server/webhookServer.js";
import { FileTokenStore, type TokenStore } from "./store/tokenStore.js";

export interface AppOptions {
  config: AppConfig;
  log: Logger;
  tokenStore?: TokenStore;
  transactionHandlers?: TransactionHandler[];
  eventHandlers?: EventHandler[];
  /** Re-fetch each transaction from the API before handling (default true). */
  verifyWebhooks?: boolean;
  /** Postgres pool. Default: one is created from DATABASE_URL, if set. */
  pool?: Pool;
}

export function createMonzoClient(config: AppConfig, tokenStore: TokenStore = new FileTokenStore(config.tokenFile)) {
  return new MonzoClient({ tokenStore, oauth: config.oauth });
}

export function createApp(opts: AppOptions) {
  const monzo = createMonzoClient(opts.config, opts.tokenStore);
  const pool = opts.pool ?? (opts.config.databaseUrl ? createPool(opts.config.databaseUrl) : undefined);
  const repo = pool ? new TransactionRepository(pool) : undefined;

  // With a database, every verified transaction is stored (handlers run side by side).
  const txHandlers = [...(repo ? [persistTransaction(repo)] : []), ...(opts.transactionHandlers ?? defaultTransactionHandlers)];
  const dispatcher = new WebhookDispatcher({ monzo, config: opts.config, log: opts.log })
    .onTransaction(...txHandlers)
    .on(...(opts.eventHandlers ?? []));

  if (!opts.config.webhookSecret) throw new Error("WEBHOOK_SECRET must be set to run the webhook server.");
  const server = createWebhookServer({
    dispatcher,
    webhookSecret: opts.config.webhookSecret,
    log: opts.log,
    verify: opts.verifyWebhooks === false ? undefined : verifyViaApi(monzo),
  });

  const scheduler = repo
    ? new SyncScheduler({
        monzo,
        repo,
        log: opts.log,
        accountId: async () => opts.config.accountId ?? (await monzo.getDefaultAccount()).id,
        intervalMs: opts.config.syncIntervalMinutes * 60_000,
        reconcileDays: opts.config.syncReconcileDays,
      })
    : undefined;

  return { monzo, dispatcher, server, pool, repo, scheduler };
}
