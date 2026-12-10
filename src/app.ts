import type { AppConfig } from "./config.js";
import { NotificationHub } from "./db/notifications.js";
import { createPool, type Pool } from "./db/pool.js";
import { TransactionRepository } from "./db/repository.js";
import { SyncScheduler } from "./db/sync.js";
import { defaultTransactionHandlers } from "./handlers/builtin.js";
import { WebhookDispatcher } from "./handlers/dispatcher.js";
import { persistTransaction } from "./handlers/persist.js";
import type { EventHandler, Logger, TransactionHandler } from "./handlers/types.js";
import { AgentTools } from "./mcp/tools.js";
import { resolveAccounts } from "./monzo/accounts.js";
import { MonzoClient } from "./monzo/client.js";
import { createWebhookServer, verifyViaApi, type RouteHandler } from "./server/webhookServer.js";
import { FileTokenStore, type TokenStore } from "./store/tokenStore.js";
import { WebAuth, deriveSessionSecret } from "./web/auth.js";
import { createMcpRoute } from "./web/mcpHttp.js";
import { DashboardQueries } from "./web/queries.js";
import { createWebRoutes } from "./web/routes.js";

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
  /** Directory of the browser app. Default: web/ at the project root. */
  staticDir?: string;
}

export function createMonzoClient(config: AppConfig, tokenStore: TokenStore = new FileTokenStore(config.tokenFile)) {
  return new MonzoClient({ tokenStore, oauth: config.oauth });
}

export function createApp(opts: AppOptions) {
  const { config, log } = opts;
  const tokenStore = opts.tokenStore ?? new FileTokenStore(config.tokenFile);
  const monzo = createMonzoClient(config, tokenStore);
  const pool = opts.pool ?? (config.databaseUrl ? createPool(config.databaseUrl, { max: 10 }) : undefined);
  const repo = pool ? new TransactionRepository(pool) : undefined;

  // With a database, every verified transaction is stored (handlers run side by side).
  const txHandlers = [...(repo ? [persistTransaction(repo)] : []), ...(opts.transactionHandlers ?? defaultTransactionHandlers)];
  const dispatcher = new WebhookDispatcher({ monzo, config, log })
    .onTransaction(...txHandlers)
    .on(...(opts.eventHandlers ?? []));

  const scheduler = repo
    ? new SyncScheduler({
        monzo,
        repo,
        log,
        accounts: () => resolveAccounts(monzo, config),
        intervalMs: config.syncIntervalMinutes * 60_000,
        reconcileDays: config.syncReconcileDays,
      })
    : undefined;

  const hub = pool ? new NotificationHub(pool, log) : undefined;

  // Agents get their own read-only pool (ideally on a read-only role via AGENT_DATABASE_URL).
  const agentUrl = config.agentDatabaseUrl ?? config.databaseUrl;
  const agentPool = config.agentApiToken && agentUrl ? createPool(agentUrl, { readOnly: true, applicationName: "mymonzo-mcp" }) : undefined;

  const auth = config.webPassword
    ? new WebAuth({
        password: config.webPassword,
        secret: config.sessionSecret ?? deriveSessionSecret(config.webPassword, config.webhookSecret),
        secureCookies: config.publicBaseUrl?.startsWith("https://") ?? false,
        trustProxy: config.trustProxy,
      })
    : undefined;

  const routes: RouteHandler[] = [];
  if (agentPool) routes.push(createMcpRoute(new AgentTools(agentPool), config.agentApiToken!));
  routes.push(
    createWebRoutes({
      config,
      auth,
      monzo,
      tokenStore,
      log,
      queries: pool ? new DashboardQueries(pool) : undefined,
      pool,
      scheduler,
      hub,
      staticDir: opts.staticDir,
      mcpEnabled: Boolean(agentPool),
    }),
  );

  if (!config.webhookSecret) throw new Error("WEBHOOK_SECRET must be set to run the server.");
  const server = createWebhookServer({
    dispatcher,
    webhookSecret: config.webhookSecret,
    log,
    verify: opts.verifyWebhooks === false ? undefined : verifyViaApi(monzo),
    routes,
  });

  async function close() {
    await scheduler?.stop();
    await hub?.close();
    await agentPool?.end();
    await pool?.end();
  }

  return { monzo, dispatcher, server, pool, repo, scheduler, hub, auth, tokenStore, close };
}
