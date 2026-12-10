import { describe, expect, it } from "vitest";
import { MonzoClient } from "../src/monzo/client.js";
import { MonzoApiError, NotAuthenticatedError } from "../src/monzo/errors.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { config, fakeFetch, route, tokens } from "./helpers.js";

const BASE = "https://api.test";

function client(fetch: typeof globalThis.fetch, store = new MemoryTokenStore(tokens())) {
  return {
    store,
    monzo: new MonzoClient({ tokenStore: store, oauth: { ...config().oauth, apiBaseUrl: BASE, fetch }, baseUrl: BASE, fetch }),
  };
}

describe("MonzoClient", () => {
  it("creates a basic feed item with form-encoded params", async () => {
    const f = fakeFetch([route("POST", "/feed", () => ({ body: {} }))]);
    const { monzo } = client(f.fetch);
    await monzo.createFeedItem({
      account_id: "acc_1",
      url: "https://example.test",
      params: { title: "Hello", image_url: "https://example.test/i.png", body: "World" },
    });
    const call = f.calls[0]!;
    expect(call.headers.Authorization).toBe("Bearer access-1");
    expect(call.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const form = new URLSearchParams(call.body);
    expect(Object.fromEntries(form)).toEqual({
      account_id: "acc_1",
      type: "basic",
      url: "https://example.test",
      "params[title]": "Hello",
      "params[image_url]": "https://example.test/i.png",
      "params[body]": "World",
    });
  });

  it("registers, lists and deletes webhooks", async () => {
    const f = fakeFetch([
      route("POST", "/webhooks", (c) => {
        const form = new URLSearchParams(c.body);
        return { body: { webhook: { id: "wh_1", account_id: form.get("account_id"), url: form.get("url") } } };
      }),
      route("GET", "/webhooks", () => ({ body: { webhooks: [{ id: "wh_1", account_id: "acc_1", url: "https://x" }] } })),
      route("DELETE", "/webhooks/wh_1", () => ({ body: {} })),
    ]);
    const { monzo } = client(f.fetch);
    expect(await monzo.registerWebhook("acc_1", "https://x")).toEqual({ id: "wh_1", account_id: "acc_1", url: "https://x" });
    expect(await monzo.listWebhooks("acc_1")).toHaveLength(1);
    expect(f.calls[1]!.url.searchParams.get("account_id")).toBe("acc_1");
    await monzo.deleteWebhook("wh_1");
    expect(f.calls[2]!.method).toBe("DELETE");
  });

  it("ensureWebhook keeps one registration and removes duplicates", async () => {
    const f = fakeFetch([
      route("GET", "/webhooks", () => ({
        body: {
          webhooks: [
            { id: "wh_a", account_id: "acc_1", url: "https://me" },
            { id: "wh_b", account_id: "acc_1", url: "https://me" },
            { id: "wh_c", account_id: "acc_1", url: "https://someone-else" },
          ],
        },
      })),
      (c) => (c.method === "DELETE" ? { body: {} } : undefined),
    ]);
    const { monzo } = client(f.fetch);
    const res = await monzo.ensureWebhook("acc_1", "https://me");
    expect(res).toEqual({ webhook: { id: "wh_a", account_id: "acc_1", url: "https://me" }, created: false });
    expect(f.calls.filter((c) => c.method === "DELETE").map((c) => c.url.pathname)).toEqual(["/webhooks/wh_b"]);
  });

  it("annotates transactions with metadata[key] form fields", async () => {
    const f = fakeFetch([route("PATCH", "/transactions/tx_1", () => ({ body: { transaction: { id: "tx_1", metadata: { a: "1" } } } }))]);
    const { monzo } = client(f.fetch);
    await monzo.annotateTransaction("tx_1", { a: "1", b: "" });
    expect(f.calls[0]!.body).toBe("metadata%5Ba%5D=1&metadata%5Bb%5D=");
  });

  it("refreshes an expired token before the request and persists the rotated refresh token", async () => {
    const f = fakeFetch([
      route("POST", "/oauth2/token", (c) => {
        const form = new URLSearchParams(c.body);
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("refresh-1");
        return {
          body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 21600, token_type: "Bearer", user_id: "user_1", client_id: "oauth2client_1" },
        };
      }),
      route("GET", "/ping/whoami", (c) => ({ body: { authenticated: c.headers.Authorization === "Bearer access-2" } })),
    ]);
    const { monzo, store } = client(f.fetch, new MemoryTokenStore(tokens({ expires_at: Date.now() - 1 })));
    expect(await monzo.whoAmI()).toEqual({ authenticated: true });
    expect(store.tokens?.refresh_token).toBe("refresh-2");
  });

  it("shares a single refresh between concurrent requests", async () => {
    let refreshes = 0;
    const f = fakeFetch([
      route("POST", "/oauth2/token", () => {
        refreshes++;
        return { body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 21600, token_type: "Bearer", user_id: "u", client_id: "c" } };
      }),
      route("GET", "/ping/whoami", () => ({ body: { authenticated: true } })),
    ]);
    const { monzo } = client(f.fetch, new MemoryTokenStore(tokens({ expires_at: 0 })));
    await Promise.all([monzo.whoAmI(), monzo.whoAmI(), monzo.whoAmI()]);
    expect(refreshes).toBe(1);
  });

  it("retries once after a 401 by refreshing", async () => {
    const f = fakeFetch([
      route("POST", "/oauth2/token", () => ({
        body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 21600, token_type: "Bearer", user_id: "u", client_id: "c" },
      })),
      route("GET", "/ping/whoami", (c) =>
        c.headers.Authorization === "Bearer access-2"
          ? { body: { authenticated: true } }
          : { status: 401, body: { code: "unauthorized.bad_access_token" } },
      ),
    ]);
    const { monzo } = client(f.fetch);
    expect(await monzo.whoAmI()).toEqual({ authenticated: true });
  });

  it("throws a typed error and detects missing app approval", async () => {
    const f = fakeFetch([
      route("GET", "/accounts", () => ({ status: 403, body: { code: "forbidden.insufficient_permissions", message: "nope" } })),
    ]);
    const { monzo } = client(f.fetch);
    const err = await monzo.listAccounts().catch((e) => e);
    expect(err).toBeInstanceOf(MonzoApiError);
    expect(err.needsAppApproval).toBe(true);
  });

  it("requires login when no tokens are stored", async () => {
    const { monzo } = client(fakeFetch([]).fetch, new MemoryTokenStore());
    await expect(monzo.whoAmI()).rejects.toBeInstanceOf(NotAuthenticatedError);
  });

  it("validates pot amounts and sends a dedupe id", async () => {
    const f = fakeFetch([route("PUT", "/pots/pot_1/deposit", () => ({ body: { id: "pot_1", balance: 100 } }))]);
    const { monzo } = client(f.fetch);
    await expect(monzo.depositIntoPot("pot_1", "acc_1", 1.5)).rejects.toThrow(RangeError);
    await monzo.depositIntoPot("pot_1", "acc_1", 150, "dedupe-1");
    expect(Object.fromEntries(new URLSearchParams(f.calls[0]!.body))).toEqual({
      source_account_id: "acc_1",
      amount: "150",
      dedupe_id: "dedupe-1",
    });
  });
});
