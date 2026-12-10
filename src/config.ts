import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { OAuthClientConfig } from "./monzo/oauth.js";

export interface AppConfig {
  oauth: OAuthClientConfig;
  port: number;
  /** Public HTTPS base URL that Monzo can reach, e.g. an ngrok/cloudflared tunnel. */
  publicBaseUrl: string | undefined;
  /** Random secret embedded in the webhook path, since Monzo does not sign webhook requests. */
  webhookSecret: string | undefined;
  tokenFile: string;
  /** Optional: restrict webhook handling and defaults to this account. */
  accountId: string | undefined;
  /** Spend at or above this many pence produces a feed item. 0 disables. */
  spendAlertThresholdPence: number;
  /** Image shown on feed items. */
  feedImageUrl: string;
  /** Postgres connection string. When set, transactions are stored in the database. */
  databaseUrl: string | undefined;
  /** How often `serve` re-syncs from the API (minutes). 0 disables the periodic sync. */
  syncIntervalMinutes: number;
  /** How many days back each periodic sync re-reads, to pick up settlements and edits. */
  syncReconcileDays: number;
  /** Password for the web interface. Unset disables it. */
  webPassword: string | undefined;
  /** Key for signing session cookies. Default: derived from WEB_PASSWORD and WEBHOOK_SECRET. */
  sessionSecret: string | undefined;
  /** Bearer token for the MCP endpoint at /mcp. Unset disables it. */
  agentApiToken: string | undefined;
  /** Database URL for agent queries (ideally a read-only role). Default: DATABASE_URL. */
  agentDatabaseUrl: string | undefined;
  /** Trust X-Forwarded-For (set when behind a reverse proxy such as Caddy). */
  trustProxy: boolean;
}

/** Load `.env` from the working directory (if present) without overriding real env vars. */
export function loadDotEnv(path = ".env"): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}. See .env.example.`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.PORT ?? 3000);
  return {
    oauth: {
      clientId: required(env, "MONZO_CLIENT_ID"),
      clientSecret: required(env, "MONZO_CLIENT_SECRET"),
      redirectUri: env.MONZO_REDIRECT_URI ?? "http://localhost:8765/oauth/callback",
    },
    port,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") || undefined,
    webhookSecret: env.WEBHOOK_SECRET || undefined,
    tokenFile: resolve(env.TOKEN_FILE ?? ".data/tokens.json"),
    accountId: env.MONZO_ACCOUNT_ID || undefined,
    spendAlertThresholdPence: Number(env.SPEND_ALERT_THRESHOLD_PENCE ?? 5000),
    feedImageUrl: env.FEED_IMAGE_URL ?? "https://www.gravatar.com/avatar/?d=identicon&s=128",
    databaseUrl: env.DATABASE_URL || undefined,
    syncIntervalMinutes: Number(env.SYNC_INTERVAL_MINUTES ?? 15),
    syncReconcileDays: Number(env.SYNC_RECONCILE_DAYS ?? 14),
    webPassword: env.WEB_PASSWORD || undefined,
    sessionSecret: env.SESSION_SECRET || undefined,
    agentApiToken: env.AGENT_API_TOKEN || undefined,
    agentDatabaseUrl: env.AGENT_DATABASE_URL || undefined,
    trustProxy: ["1", "true", "yes"].includes((env.TRUST_PROXY ?? "").toLowerCase()),
  };
}

export function webhookPath(secret: string): string {
  return `/webhooks/monzo/${encodeURIComponent(secret)}`;
}

export function webhookUrl(config: AppConfig): string {
  if (!config.publicBaseUrl) throw new Error("PUBLIC_BASE_URL must be set to register a webhook.");
  if (!config.webhookSecret) throw new Error("WEBHOOK_SECRET must be set to register a webhook.");
  return `${config.publicBaseUrl}${webhookPath(config.webhookSecret)}`;
}
