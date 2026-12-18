import { mkdtemp, readFile, stat } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { silentLogger } from "../src/logger.js";
import { InstanceSettings, MemorySettingsFile, SettingsFile, hashPassword, verifyPassword } from "../src/settings.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { config, fakeFetch, route } from "./helpers.js";

const fresh = (overrides: Parameters<typeof config>[0] = {}) =>
  config({ webhookSecret: undefined, publicBaseUrl: undefined, oauth: { clientId: "", clientSecret: "", redirectUri: "http://localhost:8765/oauth/callback" }, ...overrides });

describe("InstanceSettings", () => {
  it("hashes passwords", async () => {
    const hash = await hashPassword("correct horse");
    expect(hash).toMatch(/^scrypt\$/);
    expect(await verifyPassword("correct horse", hash)).toBe(true);
    expect(await verifyPassword("wrong horse", hash)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });

  it("creates a webhook secret on first start and keeps it in an owner-only file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mm-settings-"));
    const file = new SettingsFile(join(dir, "settings.json"));
    const cfg = fresh();
    const settings = await InstanceSettings.open(cfg, file, { generate: true });
    expect(cfg.webhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(file.path)).mode & 0o777).toBe(0o600);
    expect(settings.needsPassword).toBe(true);
    expect(settings.pendingSetupCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const again = fresh();
    await InstanceSettings.open(again, file, { generate: true });
    expect(again.webhookSecret).toBe(cfg.webhookSecret);
    expect(JSON.parse(await readFile(file.path, "utf8"))).toEqual({ webhook_secret: cfg.webhookSecret });
  });

  it("lets environment variables win, and refuses to change them", async () => {
    const file = new MemorySettingsFile({ monzo_client_id: "oauth2client_saved", monzo_client_secret: "saved", agent_api_token: "saved-token", webhook_secret: "saved-hook" });
    const cfg = fresh({ webPassword: "from-env", webhookSecret: "env-hook", oauth: { clientId: "oauth2client_env", clientSecret: "env", redirectUri: "x" } });
    const settings = await InstanceSettings.open(cfg, file);
    expect(cfg.oauth).toMatchObject({ clientId: "oauth2client_env", clientSecret: "env" });
    expect(cfg.webhookSecret).toBe("env-hook");
    // The plain-text token older versions saved still works, but is now kept only as a hash.
    expect(cfg.agentApiToken).toBeUndefined();
    expect(settings.verifyAgentToken("saved-token")).toBeDefined();
    expect(file.settings.agent_api_token).toBeUndefined();
    expect(JSON.stringify(file.settings)).not.toContain("saved-token");
    expect(settings.listAgentTokens()).toMatchObject([{ name: "Agent", hint: "oken", from_env: false }]);
    expect(settings.needsPassword).toBe(false);
    expect(settings.pendingSetupCode).toBeUndefined();
    expect(await settings.checkPassword("from-env")).toBe(true);
    await expect(settings.setMonzoClient("oauth2client_x", "y")).rejects.toThrow(/MONZO_CLIENT_ID/);
    await expect(settings.setPassword("a-long-password")).rejects.toThrow(/WEB_PASSWORD/);
  });

  it("validates the Monzo client and password, and rotates sessions with the password", async () => {
    const cfg = fresh({ webhookSecret: "hook" });
    const settings = await InstanceSettings.open(cfg, new MemorySettingsFile());
    await expect(settings.setMonzoClient("not-a-client", "s")).rejects.toThrow(/oauth2client_/);
    await expect(settings.setMonzoClient("oauth2client_abc", "has space")).rejects.toThrow(/no spaces/);
    expect(await settings.setMonzoClient(" oauth2client_abc ", "mnzconf.secret")).toBe(true);
    expect(cfg.oauth).toMatchObject({ clientId: "oauth2client_abc", clientSecret: "mnzconf.secret" });
    expect(await settings.setMonzoClient("oauth2client_abc", "mnzconf.other")).toBe(false);

    await expect(settings.setPassword("short")).rejects.toThrow(/at least/);
    await settings.setPassword("first password");
    const before = settings.sessionSecret();
    await settings.setPassword("second password");
    expect(settings.sessionSecret()).not.toBe(before);
    expect(await settings.checkPassword("second password")).toBe(true);
    expect(await settings.checkPassword("first password")).toBe(false);
  });
});

describe("setup wizard", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(overrides: Parameters<typeof config>[0] = {}) {
    const f = fakeFetch([
      route("POST", "/oauth2/token", () => ({ body: { access_token: "new", refresh_token: "r", expires_in: 3600, token_type: "Bearer", user_id: "user_9", client_id: "oauth2client_abc" } })),
    ]);
    const cfg = fresh({ oauth: { clientId: "", clientSecret: "", redirectUri: "unused", apiBaseUrl: "https://api.test", authBaseUrl: "https://auth.test/", fetch: f.fetch }, ...overrides });
    const file = new MemorySettingsFile();
    const settings = await InstanceSettings.open(cfg, file, { generate: true });
    const tokenStore = new MemoryTokenStore();
    const app = await createApp({ config: cfg, settings, log: silentLogger, tokenStore, verifyWebhooks: false });
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    close = async () => {
      await new Promise<void>((r) => {
        app.server.closeAllConnections();
        app.server.close(() => r());
      });
      await app.close();
    };
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown, cookie = "") =>
      fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });
    return { base, post, settings, file, tokenStore, cfg, f };
  }

  it("takes a fresh install from setup code to a connected Monzo account", async () => {
    const { base, post, settings, file, tokenStore, cfg } = await start();
    const code = settings.pendingSetupCode!;

    expect(await (await fetch(`${base}/api/session`)).json()).toMatchObject({ setup_required: true, authenticated: false });
    expect((await post("/api/login", { password: "" })).status).toBe(409);
    expect((await fetch(`${base}/api/status`)).status).toBe(401);

    // Claiming the install needs the code from the logs.
    expect((await post("/api/setup", { code: "AAAA-BBBB-CCCC", password: "a good long password" })).status).toBe(401);
    expect((await post("/api/setup", { code, password: "short" })).status).toBe(400);
    const claimed = await post("/api/setup", { code: code.toLowerCase().replace(/-/g, " "), password: "a good long password" });
    expect(claimed.status).toBe(200);
    const cookie = claimed.headers.get("set-cookie")!.split(";")[0]!;
    expect(settings.pendingSetupCode).toBeUndefined();
    expect(file.settings.web_password_hash).toMatch(/^scrypt\$/);
    expect((await post("/api/setup", { code, password: "a good long password" })).status).toBe(409);

    const session = (await (await fetch(`${base}/api/session`, { headers: { cookie } })).json()) as any;
    expect(session).toMatchObject({ setup_required: false, authenticated: true, monzo_ready: false });

    // The redirect URL to give Monzo comes from the address the page was opened on.
    let status = (await (await fetch(`${base}/api/status`, { headers: { cookie } })).json()) as any;
    expect(status.monzo.state).toBe("no_client");
    expect(status.oauth).toEqual({ client_id: null, configured: false, redirect_uri: `${base}/oauth/callback` });
    expect(status.locked).toEqual({ monzo_client: false, password: false, agent_token: false });
    expect((await fetch(`${base}/oauth/start`, { headers: { cookie }, redirect: "manual" })).status).toBe(400);

    expect((await post("/api/settings/monzo-client", { client_id: "nope", client_secret: "x" }, cookie)).status).toBe(400);
    expect((await post("/api/settings/monzo-client", { client_id: "oauth2client_abc", client_secret: "mnzconf.s" }, cookie)).status).toBe(200);
    expect(cfg.oauth.clientId).toBe("oauth2client_abc");
    status = (await (await fetch(`${base}/api/status`, { headers: { cookie } })).json()) as any;
    expect(status.monzo.state).toBe("not_connected");

    const startRes = await fetch(`${base}/oauth/start?next=setup`, { headers: { cookie }, redirect: "manual" });
    const location = new URL(startRes.headers.get("location")!);
    expect(location.searchParams.get("client_id")).toBe("oauth2client_abc");
    expect(location.searchParams.get("redirect_uri")).toBe(`${base}/oauth/callback`);
    const stateCookie = startRes.headers.get("set-cookie")!.split(";")[0]!;
    const done = await fetch(`${base}/oauth/callback?code=abc&state=${location.searchParams.get("state")}`, { headers: { cookie: `${cookie}; ${stateCookie}` }, redirect: "manual" });
    expect(done.headers.get("location")).toBe("/#/setup?connected=1");
    expect(tokenStore.tokens).toMatchObject({ access_token: "new" });

    // A different client invalidates the old tokens.
    await post("/api/settings/monzo-client", { client_id: "oauth2client_other", client_secret: "mnzconf.t" }, cookie);
    expect(tokenStore.tokens).toBeUndefined();
  });

  it("changes the password and logs other browsers out", async () => {
    const { base, post, settings } = await start();
    const claimed = await post("/api/setup", { code: settings.pendingSetupCode!, password: "first password" });
    const cookie = claimed.headers.get("set-cookie")!.split(";")[0]!;
    expect((await post("/api/settings/password", { current: "wrong", password: "second password" }, cookie)).status).toBe(403);
    const changed = await post("/api/settings/password", { current: "first password", password: "second password" }, cookie);
    expect(changed.status).toBe(200);
    expect((await fetch(`${base}/api/status`, { headers: { cookie } })).status).toBe(401);
    const fresh = changed.headers.get("set-cookie")!.split(";")[0]!;
    expect((await fetch(`${base}/api/status`, { headers: { cookie: fresh } })).status).toBe(200);
    expect((await post("/api/login", { password: "second password" })).status).toBe(200);
  });

  it("needs the database for agent access", async () => {
    const { post, settings } = await start();
    const cookie = (await post("/api/setup", { code: settings.pendingSetupCode!, password: "first password" })).headers.get("set-cookie")!.split(";")[0]!;
    expect((await post("/api/settings/agent-tokens", {}, cookie)).status).toBe(503);
  });

  it("keeps several agent tokens, hashed, and revokes them one at a time", async () => {
    const file = new MemorySettingsFile();
    const cfg = fresh({ webhookSecret: "hook" });
    const settings = await InstanceSettings.open(cfg, file);
    expect(settings.agentEnabled).toBe(false);

    const a = await settings.createAgentToken("  Claude   Code ");
    const b = await settings.createAgentToken("");
    expect(a.token).toMatch(/^mm_/);
    expect(a.info).toMatchObject({ name: "Claude Code", hint: a.token.slice(-4), last_used_at: null, from_env: false });
    expect(b.info.name).toBe("Agent 2");
    expect(settings.agentEnabled).toBe(true);
    expect(JSON.stringify(file.settings)).not.toContain(a.token);

    expect(settings.verifyAgentToken(a.token)).toBe(a.info.id);
    expect(settings.verifyAgentToken(b.token)).toBe(b.info.id);
    expect(settings.verifyAgentToken("mm_wrong")).toBeUndefined();
    expect(settings.verifyAgentToken("")).toBeUndefined();
    await new Promise((r) => setTimeout(r, 10));
    expect(file.settings.agent_tokens!.find((t) => t.id === a.info.id)!.last_used_at).toBeDefined();

    await expect(settings.createAgentToken("x".repeat(61))).rejects.toThrow(/60 characters/);
    expect(await settings.revokeAgentToken(a.info.id)).toBe(true);
    expect(await settings.revokeAgentToken(a.info.id)).toBe(false);
    expect(settings.verifyAgentToken(a.token)).toBeUndefined();
    expect(settings.verifyAgentToken(b.token)).toBe(b.info.id);
    await settings.revokeAllAgentTokens();
    expect(settings.agentEnabled).toBe(false);
    expect(file.settings.agent_tokens).toBeUndefined();
  });

  it("accepts AGENT_API_TOKEN alongside tokens made in the browser", async () => {
    const cfg = fresh({ webhookSecret: "hook", agentApiToken: "env-token" });
    const settings = await InstanceSettings.open(cfg, new MemorySettingsFile());
    expect(settings.agentEnabled).toBe(true);
    expect(settings.verifyAgentToken("env-token")).toBe("env");
    const made = await settings.createAgentToken("phone");
    expect(settings.verifyAgentToken(made.token)).toBe(made.info.id);
    expect(settings.listAgentTokens().map((t) => t.from_env)).toEqual([true, false]);
    await expect(settings.revokeAgentToken("env")).rejects.toThrow(/AGENT_API_TOKEN/);
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)("adds and revokes agent tokens from Settings", async () => {
    const { base, post, settings } = await start({ databaseUrl: process.env.TEST_DATABASE_URL });
    const cookie = (await post("/api/setup", { code: settings.pendingSetupCode!, password: "first password" })).headers.get("set-cookie")!.split(";")[0]!;
    const mcp = (token: string) => fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect((await mcp("anything")).status).toBe(404);

    const first = (await (await post("/api/settings/agent-tokens", { name: "laptop" }, cookie)).json()) as any;
    const second = (await (await post("/api/settings/agent-tokens", { name: "phone" }, cookie)).json()) as any;
    expect(first.token).toMatch(/^mm_/);
    expect(second.name).toBe("phone");
    expect((await mcp("wrong")).status).toBe(401);
    expect((await mcp(first.token)).status).toBe(200);
    expect((await mcp(second.token)).status).toBe(200);
    const status = (await (await fetch(`${base}/api/status`, { headers: { cookie } })).json()) as any;
    expect(status.agent).toMatchObject({ available: true, mcp_enabled: true, mcp_url: `${base}/mcp`, manageable: true });
    expect(status.agent.tokens.map((t: any) => t.name)).toEqual(["laptop", "phone"]);
    expect(JSON.stringify(status)).not.toContain(first.token);

    expect((await fetch(`${base}/api/settings/agent-tokens/${first.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/settings/agent-tokens/${first.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(404);
    expect((await mcp(first.token)).status).toBe(401);
    expect((await mcp(second.token)).status).toBe(200);

    await fetch(`${base}/api/settings/agent-tokens`, { method: "DELETE", headers: { cookie } });
    expect((await mcp(second.token)).status).toBe(404);
  });
});
