import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import { NotificationHub } from "../src/db/notifications.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { TransactionRepository } from "../src/db/repository.js";
import { WebhookDispatcher } from "../src/handlers/dispatcher.js";
import { silentLogger } from "../src/logger.js";
import { AgentTools } from "../src/mcp/tools.js";
import { MonzoClient } from "../src/monzo/client.js";
import { createWebhookServer } from "../src/server/webhookServer.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { SESSION_COOKIE, WebAuth } from "../src/web/auth.js";
import { createMcpRoute } from "../src/web/mcpHttp.js";
import { DashboardQueries, periodFor } from "../src/web/queries.js";
import { createWebRoutes, filtersFromQuery } from "../src/web/routes.js";
import { ACCOUNTS, config, fakeFetch, route, tokens, transaction } from "./helpers.js";

describe("WebAuth", () => {
  const auth = new WebAuth({ checkPassword: (p) => p === "hunter2", secret: "k", secureCookies: true });
  const req = (cookie?: string) => ({ headers: { cookie }, socket: { remoteAddress: "1.2.3.4" } }) as never;

  it("issues sessions that verify, expire and resist tampering", () => {
    const now = 1_000_000;
    const value = auth.issueSession(now);
    expect(auth.isAuthenticated(req(`${SESSION_COOKIE}=${encodeURIComponent(value)}`), now + 1000)).toBe(true);
    expect(auth.isAuthenticated(req(`${SESSION_COOKIE}=${encodeURIComponent(value)}`), now + 31 * 86400_000)).toBe(false);
    const forged = value.replace(/^\d+/, String(now + 365 * 86400_000));
    expect(auth.isAuthenticated(req(`${SESSION_COOKIE}=${encodeURIComponent(forged)}`), now)).toBe(false);
    expect(new WebAuth({ checkPassword: () => true, secret: "other", secureCookies: false }).isAuthenticated(req(`${SESSION_COOKIE}=${encodeURIComponent(value)}`), now)).toBe(false);
    expect(auth.sessionCookie()).toMatch(/HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  });

  it("locks a client out after 10 wrong passwords", async () => {
    const a = new WebAuth({ checkPassword: async (p) => p === "right", secret: "k", secureCookies: false });
    for (let i = 0; i < 10; i++) expect(await a.attemptLogin(req(), "wrong", 0)).toBe("wrong");
    expect(await a.attemptLogin(req(), "right", 1)).toBe("locked");
    expect(await a.attemptLogin(req(), "right", 16 * 60_000)).toBe("ok");
  });
});

describe("periodFor", () => {
  it("covers whole UK days, with an equal previous period", () => {
    expect(periodFor("7d", "2026-12-10")).toEqual({ start: "2026-12-04", end: "2026-12-11", prevStart: "2026-11-27", granularity: "day" });
    expect(periodFor("12m", "2026-12-10")).toEqual({ start: "2026-01-01", end: "2026-12-11", prevStart: "2025-01-01", granularity: "month" });
  });
  it("parses transaction filters from a query string", () => {
    expect(filtersFromQuery(new URLSearchParams("q=pret&direction=sideways&status=pending&min=5&pots=0"))).toMatchObject({
      text: "pret", direction: undefined, status: "pending", min_amount: 5, include_pot_transfers: false,
    });
  });
});

describe("web server", () => {
  let server: ReturnType<typeof createWebhookServer> | undefined;
  let staticDir: string;
  let pool: Pool | undefined;
  let hub: NotificationHub | undefined;
  const url = process.env.TEST_DATABASE_URL;

  beforeAll(async () => {
    staticDir = await mkdtemp(join(tmpdir(), "mm-web-"));
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>t</title>");
    await writeFile(join(staticDir, "app.js"), "console.log(1)");
    if (url) {
      pool = createPool(url);
      await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
      await migrate(pool);
      hub = new NotificationHub(pool, silentLogger);
    }
  });
  afterAll(async () => {
    await hub?.close();
    await pool?.end();
  });
  afterEach(() => new Promise<void>((r) => {
    if (!server) return r();
    server.closeAllConnections();
    server.close(() => r());
  }));

  async function start(opts: { db?: boolean; monzoRoutes?: Parameters<typeof fakeFetch>[0]; signedIn?: boolean; mcp?: boolean } = {}) {
    const f = fakeFetch(opts.monzoRoutes ?? []);
    const cfg = config({
      webPassword: "pw",
      publicBaseUrl: "https://money.example",
      oauth: { clientId: "c", clientSecret: "s", redirectUri: "https://money.example/oauth/callback", apiBaseUrl: "https://api.test", authBaseUrl: "https://auth.test/", fetch: f.fetch },
    });
    const tokenStore = new MemoryTokenStore(opts.signedIn === false ? undefined : tokens());
    const monzo = new MonzoClient({ tokenStore, oauth: cfg.oauth });
    const auth = new WebAuth({ checkPassword: (p) => p === "pw", secret: "k", secureCookies: false });
    const routes = [];
    if (opts.mcp && pool) routes.push(createMcpRoute(() => new AgentTools(pool!), { agentEnabled: true, verifyAgentToken: (t) => (["agent-secret", "second-client"].includes(t) ? t : undefined) }));
    routes.push(createWebRoutes({
      config: cfg, auth, monzo, tokenStore, log: silentLogger, staticDir,
      queries: opts.db && pool ? new DashboardQueries(pool) : undefined,
      pool: opts.db ? pool : undefined,
      hub: opts.db ? hub : undefined,
    }));
    server = createWebhookServer({ dispatcher: new WebhookDispatcher({ monzo, config: cfg, log: silentLogger }), webhookSecret: "s3cret", log: silentLogger, routes });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    return { base, cookie, f, tokenStore };
  }

  it("serves the app and protects the API", async () => {
    const { base, cookie } = await start();
    const index = await fetch(`${base}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect((await fetch(`${base}/app.js`)).headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/%2e%2e/package.json`)).status).toBe(404);
    expect((await fetch(`${base}/api/status`)).status).toBe(401);
    expect(await (await fetch(`${base}/api/session`, { headers: { cookie } })).json()).toMatchObject({ enabled: true, authenticated: true });

    const wrong = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "nope" }) });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("set-cookie")).toBeNull();

    const crossSite = await fetch(`${base}/api/webhook`, { method: "POST", headers: { cookie, Origin: "https://evil.example" } });
    expect(crossSite.status).toBe(403);
    // Webhooks still work alongside the web routes.
    expect((await fetch(`${base}/webhooks/monzo/wrong`, { method: "POST" })).status).toBe(404);
  });

  it("connects Monzo through OAuth in the browser", async () => {
    const { base, cookie, f, tokenStore } = await start({
      signedIn: false,
      monzoRoutes: [route("POST", "/oauth2/token", () => ({ body: { access_token: "new", refresh_token: "r", expires_in: 3600, token_type: "Bearer", user_id: "user_9", client_id: "c" } }))],
    });
    const startRes = await fetch(`${base}/oauth/start`, { headers: { cookie }, redirect: "manual" });
    expect(startRes.status).toBe(302);
    const location = new URL(startRes.headers.get("location")!);
    expect(location.origin).toBe("https://auth.test");
    expect(location.searchParams.get("redirect_uri")).toBe("https://money.example/oauth/callback");
    const stateCookie = startRes.headers.get("set-cookie")!.split(";")[0]!;
    const state = location.searchParams.get("state")!;

    const bad = await fetch(`${base}/oauth/callback?code=abc&state=forged`, { headers: { cookie: `${cookie}; ${stateCookie}` }, redirect: "manual" });
    expect(bad.status).toBe(400);
    expect(tokenStore.tokens).toBeUndefined();

    const ok = await fetch(`${base}/oauth/callback?code=abc&state=${state}`, { headers: { cookie: `${cookie}; ${stateCookie}` }, redirect: "manual" });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/#/settings?connected=1");
    expect(tokenStore.tokens).toMatchObject({ access_token: "new", user_id: "user_9" });
    expect(new URLSearchParams(f.calls.at(-1)!.body).get("code")).toBe("abc");
  });

  it("reports Monzo approval state and registers the webhook", async () => {
    const { base, cookie } = await start({
      monzoRoutes: [
        route("GET", "/accounts", () => ({ status: 403, body: { code: "forbidden.insufficient_permissions", message: "approve" } })),
      ],
    });
    const status = (await (await fetch(`${base}/api/status`, { headers: { cookie } })).json()) as any;
    expect(status.monzo.state).toBe("needs_approval");
    expect(status.oauth).toMatchObject({ configured: true, redirect_uri: "https://money.example/oauth/callback" });

    const res = await fetch(`${base}/api/webhook`, { method: "POST", headers: { cookie, "Content-Type": "application/json" } });
    expect(res.status).toBe(500);
    expect(((await res.json()) as any).error).toMatch(/Approve access in the Monzo app/);
  });

  describe.skipIf(!url)("with a database", () => {
    it("serves dashboard data, transactions and live events", async () => {
      const repo = new TransactionRepository(pool!);
      await pool!.query("TRUNCATE transactions, merchants, balance_snapshots, sync_state");
      const today = new Date().toISOString();
      await repo.upsertTransaction(transaction({ id: "tx_a", amount: -1200, created: today }), "sync");
      await repo.upsertTransaction(transaction({ id: "tx_b", amount: 50000, created: today, merchant: null, counterparty: { name: "Employer" }, category: "income" }), "sync");
      await repo.recordBalance("acc_1", { balance: 100, total_balance: 200, spend_today: -1200, currency: "GBP" });
      const { base, cookie } = await start({ db: true });

      const d = (await (await fetch(`${base}/api/dashboard?range=7d`, { headers: { cookie } })).json()) as any;
      expect(d.totals).toMatchObject({ spent: 1200, income: 50000, spend_count: 1 });
      expect(d.series).toHaveLength(7);
      expect(d.series.reduce((a: number, p: { spent: number }) => a + p.spent, 0)).toBe(1200);
      expect(d.categories).toEqual([{ category: "groceries", spent: 1200, transactions: 1 }]);
      expect(d.balance).toMatchObject({ balance: 100 });

      const list = (await (await fetch(`${base}/api/transactions?direction=in`, { headers: { cookie } })).json()) as any;
      expect(list.rows.map((r: { id: string }) => r.id)).toEqual(["tx_b"]);
      const detail = (await (await fetch(`${base}/api/transactions/tx_a`, { headers: { cookie } })).json()) as any;
      expect(detail).toMatchObject({ id: "tx_a", merchant_name: "Waitrose", raw: { id: "tx_a" } });
      expect((await fetch(`${base}/api/transactions/nope`, { headers: { cookie } })).status).toBe(404);

      // Server-sent events: a new transaction reaches the browser.
      const controller = new AbortController();
      const events = await fetch(`${base}/api/events`, { headers: { cookie }, signal: controller.signal });
      expect(events.headers.get("content-type")).toBe("text/event-stream");
      const reader = events.body!.getReader();
      await reader.read(); // retry: line
      await new Promise((r) => setTimeout(r, 200));
      await repo.upsertTransaction(transaction({ id: "tx_live", amount: -333 }), "webhook");
      let text = "";
      while (!text.includes("tx_live")) text += new TextDecoder().decode((await reader.read()).value);
      expect(text).toContain("event: transaction");
      controller.abort();
    });

    it("shows accounts together or one at a time", async () => {
      const repo = new TransactionRepository(pool!);
      await pool!.query("TRUNCATE transactions, merchants, accounts, balance_snapshots, sync_state");
      await repo.upsertAccount({ ...ACCOUNTS[2]!, id: "acc_1" });
      await repo.upsertAccount({ ...ACCOUNTS[0]!, id: "acc_j" });
      const today = new Date().toISOString();
      await repo.upsertTransaction(transaction({ id: "tx_me", amount: -1000, created: today }), "sync");
      await repo.upsertTransaction(transaction({ id: "tx_us", account_id: "acc_j", amount: -3000, created: today }), "sync");
      await repo.recordBalance("acc_1", { balance: 100, total_balance: 100, spend_today: 0, currency: "GBP" });
      await repo.recordBalance("acc_j", { balance: 900, total_balance: 1900, spend_today: 0, currency: "GBP" });
      const { base, cookie } = await start({ db: true });
      const get = async (path: string) => (await (await fetch(`${base}${path}`, { headers: { cookie } })).json()) as any;

      expect((await get("/api/accounts")).accounts).toMatchObject([
        { id: "acc_1", name: "Personal", transactions: 1 },
        { id: "acc_j", name: "Joint", owners: "Alex & Sam", transactions: 1 },
      ]);
      const all = await get("/api/dashboard?range=7d");
      expect(all.balance).toMatchObject({ balance: 1000, total_balance: 2000 });
      expect(all.balances.map((b: any) => b.name)).toEqual(["Personal", "Joint"]);
      expect(all.totals.spent).toBe(4000);
      const joint = await get("/api/dashboard?range=7d&account=acc_j");
      expect(joint).toMatchObject({ account_id: "acc_j", balance: { balance: 900 }, totals: { spent: 3000 } });
      expect((await get("/api/transactions?account=acc_1")).rows.map((r: any) => [r.id, r.account_name])).toEqual([["tx_me", "Personal"]]);
    });

    it("imports a Monzo CSV export from an upload, with a dry run first", async () => {
      await pool!.query("TRUNCATE transactions, accounts");
      const csv = readFileSync(new URL("./fixtures/monzo-export.csv", import.meta.url), "utf8");
      const { base, cookie } = await start({ db: true });
      const post = (q: string) => fetch(`${base}/api/import${q}`, { method: "POST", headers: { cookie, "Content-Type": "text/csv" }, body: csv });

      // No account known yet, and the (fake) API has none either.
      expect((await post("?dry_run=1")).status).toBe(500);

      const preview = (await (await post("?dry_run=1&account=acc_x")).json()) as any;
      expect(preview).toMatchObject({ rows: 5, inserted: 5, dryRun: true, error_count: 1, accountId: "acc_x" });
      const done = (await (await post("?account=acc_x")).json()) as any;
      expect(done).toMatchObject({ inserted: 5, dryRun: false });
      expect((await pool!.query("SELECT count(*)::int AS n FROM transactions WHERE source = 'import'")).rows[0].n).toBe(5);

      const crossSite = await fetch(`${base}/api/import?account=acc_x`, { method: "POST", headers: { cookie, Origin: "https://evil.example" }, body: csv });
      expect(crossSite.status).toBe(403);
    });

    it("serves MCP over HTTP with a bearer token", async () => {
      const { base } = await start({ db: true, mcp: true });
      const call = (token?: string) => fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect((await call()).status).toBe(401);
      expect((await call("wrong")).status).toBe(401);
      const ok = await call("agent-secret");
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as any;
      expect(body.result.tools.map((t: { name: string }) => t.name)).toContain("search_transactions");

      // Claude's custom connectors reserve Authorization, so the token also works as X-API-Key.
      const viaKey = (key: string) => fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-API-Key": key },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect((await viaKey("wrong")).status).toBe(401);
      expect((await viaKey("agent-secret")).status).toBe(200);
      // Each client can have its own token.
      expect((await call("second-client")).status).toBe(200);
    });
  });
});
