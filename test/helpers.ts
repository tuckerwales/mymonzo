import type { AppConfig } from "../src/config.js";
import type { Account, TokenSet, Transaction } from "../src/monzo/types.js";

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
}

type Route = (call: RecordedCall) => { status?: number; body?: unknown } | undefined;

/** A fetch stand-in that records requests and answers from a list of routes. */
export function fakeFetch(routes: Route[]) {
  const calls: RecordedCall[] = [];
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: RecordedCall = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body: init.body == null ? "" : String(init.body),
    };
    calls.push(call);
    for (const route of routes) {
      const r = route(call);
      if (r) {
        return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status ?? 200 });
      }
    }
    return new Response(JSON.stringify({ code: "not_found", message: "no route" }), { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, calls };
}

export const route =
  (method: string, path: string, respond: (call: RecordedCall) => { status?: number; body?: unknown }): Route =>
  (call) =>
    call.method === method && call.url.pathname === path ? respond(call) : undefined;

export function tokens(overrides: Partial<TokenSet> = {}): TokenSet {
  return {
    access_token: "access-1",
    refresh_token: "refresh-1",
    expires_at: Date.now() + 3600_000,
    token_type: "Bearer",
    user_id: "user_1",
    client_id: "oauth2client_1",
    ...overrides,
  };
}

export function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    oauth: { clientId: "oauth2client_1", clientSecret: "shh", redirectUri: "http://localhost:8765/oauth/callback" },
    port: 0,
    publicBaseUrl: "https://example.test",
    webhookSecret: "s3cret",
    tokenFile: "/dev/null",
    settingsFile: "/dev/null",
    accountIds: undefined,
    accountTypes: ["uk_retail", "uk_retail_joint"],
    spendAlertThresholdPence: 5000,
    feedImageUrl: "https://example.test/icon.png",
    databaseUrl: undefined,
    syncIntervalMinutes: 0,
    syncReconcileDays: 14,
    webPassword: undefined,
    sessionSecret: undefined,
    agentApiToken: undefined,
    agentDatabaseUrl: undefined,
    trustProxy: false,
    ...overrides,
  };
}

export function transaction(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: "tx_1",
    account_id: "acc_1",
    amount: -7500,
    currency: "GBP",
    created: "2026-12-10T12:00:00Z",
    description: "WAITROSE",
    merchant: { id: "merch_1", group_id: "grp_1", name: "Waitrose", logo: "https://example.test/w.png", emoji: "🛒", category: "groceries" },
    metadata: {},
    notes: "",
    is_load: false,
    category: "groceries",
    ...overrides,
  };
}

/** A login with personal, joint, closed and business accounts. */
const owner = (first: string) => ({ user_id: `user_${first}`, preferred_name: `${first} Smith`, preferred_first_name: first });
export const ACCOUNTS: Account[] = [
  { id: "acc_joint", type: "uk_retail_joint", description: "joint", currency: "GBP", closed: false, created: "2022-01-01T00:00:00Z", owners: [owner("Alex"), owner("Sam")] },
  { id: "acc_old", type: "uk_retail", description: "old", currency: "GBP", closed: true, created: "2018-01-01T00:00:00Z", owners: [owner("Alex")] },
  { id: "acc_me", type: "uk_retail", description: "me", currency: "GBP", closed: false, created: "2020-01-01T00:00:00Z", owners: [owner("Alex")] },
  { id: "acc_biz", type: "uk_business", description: "biz", currency: "GBP", closed: false, created: "2021-01-01T00:00:00Z", owners: [owner("Alex")] },
] as Account[];
