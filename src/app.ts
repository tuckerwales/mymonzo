import type { AppConfig } from "./config.js";
import { defaultTransactionHandlers } from "./handlers/builtin.js";
import { WebhookDispatcher } from "./handlers/dispatcher.js";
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
}

export function createMonzoClient(config: AppConfig, tokenStore: TokenStore = new FileTokenStore(config.tokenFile)) {
  return new MonzoClient({ tokenStore, oauth: config.oauth });
}

export function createApp(opts: AppOptions) {
  const monzo = createMonzoClient(opts.config, opts.tokenStore);
  const dispatcher = new WebhookDispatcher({ monzo, config: opts.config, log: opts.log })
    .onTransaction(...(opts.transactionHandlers ?? defaultTransactionHandlers))
    .on(...(opts.eventHandlers ?? []));

  if (!opts.config.webhookSecret) throw new Error("WEBHOOK_SECRET must be set to run the webhook server.");
  const server = createWebhookServer({
    dispatcher,
    webhookSecret: opts.config.webhookSecret,
    log: opts.log,
    verify: opts.verifyWebhooks === false ? undefined : verifyViaApi(monzo),
  });
  return { monzo, dispatcher, server };
}
