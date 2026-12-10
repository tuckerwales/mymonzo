import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { webhookUrl, type AppConfig } from "../config.js";
import type { NotificationHub } from "../db/notifications.js";
import type { SyncScheduler } from "../db/sync.js";
import type { Logger } from "../handlers/types.js";
import type { MonzoClient } from "../monzo/client.js";
import { MonzoApiError, NotAuthenticatedError } from "../monzo/errors.js";
import { accountLabel, ensureWebhooks, resolveAccounts } from "../monzo/accounts.js";
import { buildAuthorizationUrl, exchangeAuthorizationCode, generateState } from "../monzo/oauth.js";
import type { SearchFilters } from "../mcp/tools.js";
import { importMonzoExport, resolveImportAccount } from "../import/importer.js";
import type { Pool } from "../db/pool.js";
import { readBody, send, type RouteHandler } from "../server/webhookServer.js";
import type { TokenStore } from "../store/tokenStore.js";
import type { WebAuth } from "./auth.js";
import { parseCookies } from "./auth.js";
import { RANGES, type DashboardQueries, type RangeKey } from "./queries.js";

export const OAUTH_CALLBACK_PATH = "/oauth/callback";
const OAUTH_STATE_COOKIE = "mm_oauth_state";

/** The browser app lives in web/ at the project root (same relative path from src/ and dist/). */
export const DEFAULT_STATIC_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

export interface WebDeps {
  config: AppConfig;
  /** Undefined when WEB_PASSWORD is not set: the UI then explains how to enable it. */
  auth: WebAuth | undefined;
  monzo: MonzoClient;
  tokenStore: TokenStore;
  log: Logger;
  /** Undefined without DATABASE_URL. */
  queries?: DashboardQueries;
  /** Read-write pool, for imports. */
  pool?: Pool;
  scheduler?: SyncScheduler;
  hub?: NotificationHub;
  staticDir?: string;
  /** Whether the MCP endpoint is enabled (AGENT_API_TOKEN set). */
  mcpEnabled?: boolean;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location, "Cache-Control": "no-store", ...headers });
  res.end();
}

function htmlMessage(res: ServerResponse, status: number, title: string, message: string) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
    `<title>${esc(title)}</title><link rel="stylesheet" href="/styles.css">` +
    `<main class="message-page"><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="/#/settings">Back to settings</a></p></main>`;
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

/** Reject cross-site state-changing requests (on top of SameSite=Lax cookies). */
function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const num = (v: string | null) => (v === null || v === "" || Number.isNaN(Number(v)) ? undefined : Number(v));
const str = (v: string | null) => (v === null || v === "" ? undefined : v);

export function filtersFromQuery(params: URLSearchParams): SearchFilters {
  const direction = params.get("direction");
  const status = params.get("status");
  return {
    text: str(params.get("q"))?.slice(0, 200),
    category: str(params.get("category")),
    from: str(params.get("from")),
    to: str(params.get("to")),
    min_amount: num(params.get("min")),
    max_amount: num(params.get("max")),
    direction: direction === "in" || direction === "out" ? direction : undefined,
    status: status === "pending" || status === "settled" || status === "declined" ? status : undefined,
    include_pot_transfers: params.get("pots") !== "0",
    account_id: str(params.get("account")),
    limit: num(params.get("limit")),
    offset: num(params.get("offset")),
  };
}

export function createWebRoutes(deps: WebDeps): RouteHandler {
  const staticDir = resolve(deps.staticDir ?? DEFAULT_STATIC_DIR);
  const { config, auth, monzo, log } = deps;

  async function monzoStatus() {
    const tokens = await deps.tokenStore.load();
    if (!tokens) return { state: "not_connected" as const };
    try {
      const accounts = (await resolveAccounts(monzo, config)).map((a) => ({ id: a.id, type: a.type, name: accountLabel(a) }));
      return { state: "connected" as const, user_id: tokens.user_id, accounts };
    } catch (err) {
      if (err instanceof MonzoApiError && err.needsAppApproval) return { state: "needs_approval" as const };
      if (err instanceof NotAuthenticatedError || (err instanceof MonzoApiError && err.isUnauthorized)) return { state: "expired" as const };
      return { state: "error" as const, error: err instanceof Error ? err.message : String(err) };
    }
  }


  function expectedWebhookUrl(): string | null {
    try {
      return webhookUrl(config);
    } catch {
      return null;
    }
  }

  function expectedRedirectUri(): string | null {
    return config.publicBaseUrl ? `${config.publicBaseUrl}${OAUTH_CALLBACK_PATH}` : null;
  }

  async function serveStatic(res: ServerResponse, pathname: string): Promise<boolean> {
    const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
    const file = resolve(staticDir, rel);
    if (!file.startsWith(staticDir + sep)) return false;
    const type = MIME[extname(file)];
    if (!type) return false;
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": type,
      "Content-Length": body.length,
      "Cache-Control": type.startsWith("text/html") ? "no-cache" : "public, max-age=300",
    });
    res.end(body);
    return true;
  }

  const handle: RouteHandler = async (req, res, url) => {
    const { pathname } = url;
    const method = req.method ?? "GET";

    // ---- Session ---------------------------------------------------------
    if (pathname === "/api/session" && method === "GET") {
      json(res, 200, {
        enabled: Boolean(auth),
        authenticated: auth ? auth.isAuthenticated(req) : false,
        database: Boolean(deps.queries),
      });
      return true;
    }
    if (pathname === "/api/login" && method === "POST") {
      if (!auth) return json(res, 503, { error: "Set WEB_PASSWORD to enable the web interface." }), true;
      if (!sameOrigin(req)) return json(res, 403, { error: "Cross-site request refused" }), true;
      const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
      const outcome = auth.attemptLogin(req, typeof body.password === "string" ? body.password : "");
      if (outcome === "locked") return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." }), true;
      if (outcome === "wrong") {
        await new Promise((r) => setTimeout(r, 500));
        return json(res, 401, { error: "Wrong password." }), true;
      }
      json(res, 200, { ok: true }, { "Set-Cookie": auth.sessionCookie() });
      return true;
    }
    if (pathname === "/api/logout" && method === "POST") {
      json(res, 200, { ok: true }, auth ? { "Set-Cookie": auth.clearCookie() } : {});
      return true;
    }

    const isApi = pathname.startsWith("/api/");
    const isOAuth = pathname === "/oauth/start" || pathname === OAUTH_CALLBACK_PATH;
    if (!isApi && !isOAuth) {
      return method === "GET" || method === "HEAD" ? serveStatic(res, pathname) : false;
    }

    // ---- Everything below needs a session -------------------------------------
    if (!auth) return json(res, 503, { error: "Set WEB_PASSWORD to enable the web interface." }), true;
    if (!auth.isAuthenticated(req)) {
      if (isOAuth) return redirect(res, "/"), true;
      return json(res, 401, { error: "Not logged in" }), true;
    }
    if (method !== "GET" && !sameOrigin(req)) return json(res, 403, { error: "Cross-site request refused" }), true;

    // ---- Monzo OAuth in the browser ---------------------------------------------
    if (pathname === "/oauth/start" && method === "GET") {
      const expected = expectedRedirectUri();
      if (!expected || config.oauth.redirectUri !== expected) {
        htmlMessage(res, 400, "Redirect URL not set up",
          `Set MONZO_REDIRECT_URI=${expected ?? "<PUBLIC_BASE_URL>/oauth/callback"} in the server's environment, and the same Redirect URL on your client at developers.monzo.com, then restart.`);
        return true;
      }
      const state = generateState();
      redirect(res, buildAuthorizationUrl(config.oauth, state), {
        "Set-Cookie": auth.cookie(OAUTH_STATE_COOKIE, auth.signValue(state, 15 * 60_000), 15 * 60_000),
      });
      return true;
    }
    if (pathname === OAUTH_CALLBACK_PATH && method === "GET") {
      const expectedState = auth.verifyValue(parseCookies(req.headers.cookie)[OAUTH_STATE_COOKIE]);
      const clear = { "Set-Cookie": auth.clearCookie(OAUTH_STATE_COOKIE) };
      if (!expectedState || url.searchParams.get("state") !== expectedState) {
        res.setHeader("Set-Cookie", clear["Set-Cookie"]);
        htmlMessage(res, 400, "Login failed", "The login link expired or did not match. Start again from settings.");
        return true;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        htmlMessage(res, 400, "Login failed", `Monzo returned: ${url.searchParams.get("error") ?? "no code"}`);
        return true;
      }
      try {
        const tokens = await exchangeAuthorizationCode(config.oauth, code);
        await deps.tokenStore.save(tokens);
        log.info("connected Monzo account via web", { user_id: tokens.user_id });
      } catch (err) {
        log.error("oauth code exchange failed", { error: err instanceof Error ? err.message : String(err) });
        htmlMessage(res, 502, "Login failed", "Could not exchange the code with Monzo. Check the server logs.");
        return true;
      }
      redirect(res, "/#/settings?connected=1", clear);
      return true;
    }

    // ---- API ------------------------------------------------------------------
    if (pathname === "/api/status" && method === "GET") {
      const monzoState = await monzoStatus();
      const expectedHook = expectedWebhookUrl();
      const hookAccounts = monzoState.state === "connected"
        ? await Promise.all(monzoState.accounts.map(async (a) => {
          const hooks = await monzo.listWebhooks(a.id).catch(() => null);
          return { id: a.id, name: a.name, registered: Boolean(expectedHook && hooks?.some((w) => w.url === expectedHook)), error: hooks === null };
        }))
        : [];
      json(res, 200, {
        monzo: monzoState,
        webhook: {
          expected_url_set: Boolean(expectedHook),
          registered: hookAccounts.length > 0 && hookAccounts.every((a) => a.registered),
          accounts: hookAccounts,
        },
        oauth: {
          redirect_uri: config.oauth.redirectUri,
          expected_redirect_uri: expectedRedirectUri(),
          ready: Boolean(expectedRedirectUri()) && config.oauth.redirectUri === expectedRedirectUri(),
        },
        database: Boolean(deps.queries),
        sync: deps.queries ? await deps.queries.syncState() : [],
        sync_interval_minutes: config.syncIntervalMinutes,
        agent: { mcp_enabled: Boolean(deps.mcpEnabled), mcp_url: config.publicBaseUrl ? `${config.publicBaseUrl}/mcp` : "/mcp" },
      });
      return true;
    }
    if (pathname === "/api/webhook" && method === "POST") {
      const hookUrl = expectedWebhookUrl();
      if (!hookUrl) return json(res, 400, { error: "Set PUBLIC_BASE_URL and WEBHOOK_SECRET first." }), true;
      const accounts = await resolveAccounts(monzo, config);
      const results = await ensureWebhooks(monzo, accounts.map((a) => a.id), hookUrl);
      json(res, 200, { ok: true, results });
      return true;
    }

    const queries = deps.queries;
    if (!queries) return json(res, 503, { error: "Set DATABASE_URL to enable the transactions database." }), true;

    if (pathname === "/api/sync" && method === "POST") {
      if (!deps.scheduler) return json(res, 503, { error: "Sync is not available." }), true;
      const body = await readJson(req);
      await deps.scheduler.runOnce({ full: body.full === true });
      json(res, 200, { sync: await queries.syncState() });
      return true;
    }
    if (pathname === "/api/import" && method === "POST") {
      if (!deps.pool) return json(res, 503, { error: "Imports need the database." }), true;
      const csv = await readBody(req, 64 * 1024 * 1024);
      const requested = url.searchParams.get("account") || undefined;
      if (requested && !/^acc_[A-Za-z0-9]+$/.test(requested)) return json(res, 400, { error: "Invalid account id" }), true;
      const target = await resolveImportAccount(deps.pool, requested, async () => (await resolveAccounts(monzo, config)).map((a) => a.id));
      const summary = await importMonzoExport(deps.pool, csv, target, { dryRun: url.searchParams.get("dry_run") === "1" });
      log.info("imported Monzo export", { ...summary, errors: summary.errors.length });
      json(res, 200, { ...summary, errors: summary.errors.slice(0, 50), error_count: summary.errors.length });
      return true;
    }
    if (pathname === "/api/dashboard" && method === "GET") {
      const r = url.searchParams.get("range") ?? "30d";
      const range = (r in RANGES ? r : "30d") as RangeKey;
      json(res, 200, await queries.dashboard(range, url.searchParams.get("account") || undefined));
      return true;
    }
    if (pathname === "/api/transactions" && method === "GET") {
      json(res, 200, await queries.transactions(filtersFromQuery(url.searchParams)));
      return true;
    }
    const txMatch = /^\/api\/transactions\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (txMatch && method === "GET") {
      const tx = await queries.transaction(txMatch[1]!);
      json(res, tx ? 200 : 404, tx ?? { error: "Not found" });
      return true;
    }
    if (pathname === "/api/accounts" && method === "GET") {
      json(res, 200, { accounts: await queries.accounts() });
      return true;
    }
    if (pathname === "/api/categories" && method === "GET") {
      json(res, 200, { categories: await queries.categories() });
      return true;
    }
    if (pathname === "/api/events" && method === "GET") {
      if (!deps.hub) return json(res, 503, { error: "Live updates unavailable" }), true;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 5000\n\n");
      const unsubscribe = deps.hub.subscribe((payload) => res.write(`event: transaction\ndata: ${JSON.stringify(payload)}\n\n`));
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => {
        unsubscribe();
        clearInterval(ping);
      });
      return true;
    }

    send(res, 404, { error: "Not found" });
    return true;
  };

  return async (req, res, url) => {
    try {
      return await handle(req, res, url);
    } catch (err) {
      if (!url.pathname.startsWith("/api/") || res.headersSent) throw err;
      log.error("api request failed", { path: url.pathname, error: err instanceof Error ? err.message : String(err) });
      json(res, err instanceof SyntaxError ? 400 : 500, { error: errorMessage(err) });
      return true;
    }
  };
}

/** Collects a typed error message for API callers. */
export function errorMessage(err: unknown): string {
  if (err instanceof MonzoApiError && err.needsAppApproval) return "Approve access in the Monzo app first.";
  return err instanceof Error ? err.message : String(err);
}
