import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { defaultTransactionHandlers, spendAlert } from "../src/handlers/builtin.js";
import { WebhookDispatcher } from "../src/handlers/dispatcher.js";
import type { HandlerContext, TransactionHandler } from "../src/handlers/types.js";
import { silentLogger } from "../src/logger.js";
import { MonzoClient } from "../src/monzo/client.js";
import { createWebhookServer, verifyViaApi } from "../src/server/webhookServer.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { config, fakeFetch, route, tokens, transaction } from "./helpers.js";

function ctxWith(fetch: typeof globalThis.fetch, overrides = {}): HandlerContext {
  const monzo = new MonzoClient({ tokenStore: new MemoryTokenStore(tokens()), baseUrl: "https://api.test", fetch });
  return { monzo, config: config(overrides), log: silentLogger };
}

describe("built-in handlers", () => {
  it("spendAlert posts a feed item for large spends only", async () => {
    const f = fakeFetch([route("POST", "/feed", () => ({ body: {} }))]);
    const ctx = ctxWith(f.fetch);
    await spendAlert.handle(transaction({ amount: -4999 }), ctx);
    await spendAlert.handle(transaction({ amount: 10000 }), ctx); // incoming money
    await spendAlert.handle(transaction({ amount: -9000, decline_reason: "INSUFFICIENT_FUNDS" }), ctx);
    await spendAlert.handle(transaction({ amount: -9000, metadata: { pot_id: "pot_1" } }), ctx);
    expect(f.calls).toHaveLength(0);

    await spendAlert.handle(transaction({ amount: -7500 }), ctx);
    const form = new URLSearchParams(f.calls[0]!.body);
    expect(form.get("params[title]")).toBe("🛒 Big spend: £75.00");
    expect(form.get("params[body]")).toContain("Waitrose");
    expect(form.get("params[image_url]")).toBe("https://example.test/w.png");
  });
});

describe("WebhookDispatcher", () => {
  it("runs handlers, isolates failures and dedupes redeliveries", async () => {
    const seen: string[] = [];
    const ok: TransactionHandler = { name: "ok", handle: (tx) => void seen.push(tx.id) };
    const boom: TransactionHandler = { name: "boom", handle: () => { throw new Error("kaboom"); } };
    const d = new WebhookDispatcher(ctxWith(fakeFetch([]).fetch)).onTransaction(boom, ok);

    const event = { type: "transaction.created", data: transaction() };
    const first = await d.dispatch(event);
    expect(first.status).toBe("handled");
    expect(first.failures.map((f) => f.handler)).toEqual(["boom"]);
    expect(seen).toEqual(["tx_1"]);

    expect((await d.dispatch(event)).status).toBe("duplicate");
    expect(seen).toEqual(["tx_1"]);
  });

  it("ignores events for accounts outside MONZO_ACCOUNT_IDS", async () => {
    const seen: string[] = [];
    const d = new WebhookDispatcher(ctxWith(fakeFetch([]).fetch, { accountIds: ["acc_mine", "acc_joint"] })).onTransaction({
      name: "x",
      handle: (tx) => void seen.push(tx.id),
    });
    expect((await d.dispatch({ type: "transaction.created", data: transaction() })).status).toBe("ignored");
    expect(seen).toEqual([]);
  });

  it("routes non-transaction events to event handlers", async () => {
    const types: string[] = [];
    const d = new WebhookDispatcher(ctxWith(fakeFetch([]).fetch)).on({ name: "all", type: "*", handle: (e) => void types.push(e.type) });
    await d.dispatch({ type: "something.else", data: { id: "x" } });
    expect(types).toEqual(["something.else"]);
  });
});

describe("webhook server", () => {
  let server: ReturnType<typeof createWebhookServer> | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  async function start(fetch: typeof globalThis.fetch, handlers: TransactionHandler[], verify = false) {
    const ctx = ctxWith(fetch);
    const dispatcher = new WebhookDispatcher(ctx).onTransaction(...handlers);
    server = createWebhookServer({
      dispatcher,
      webhookSecret: "s3cret",
      log: silentLogger,
      verify: verify ? verifyViaApi(ctx.monzo) : undefined,
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const post = (url: string, body: unknown) =>
    fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("rejects requests without the right secret", async () => {
    const base = await start(fakeFetch([]).fetch, []);
    expect((await post(`${base}/webhooks/monzo/wrong`, { type: "x", data: {} })).status).toBe(404);
    expect((await fetch(`${base}/webhooks/monzo/s3cret`)).status).toBe(405);
    expect((await post(`${base}/webhooks/monzo/s3cret`, "not json")).status).toBe(400);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it("acknowledges and runs the default handlers end to end", async () => {
    const f = fakeFetch([route("POST", "/feed", () => ({ body: {} }))]);
    const base = await start(f.fetch, defaultTransactionHandlers.filter((h) => h.name !== "log-transaction"));
    const res = await post(`${base}/webhooks/monzo/s3cret`, { type: "transaction.created", data: transaction() });
    expect(res.status).toBe(200);
    await server!.idle();
    expect(f.calls.map((c) => c.url.pathname)).toEqual(["/feed"]);
  });

  it("with verification, uses the API's copy of the transaction and drops unknown ones", async () => {
    const seen: number[] = [];
    const f = fakeFetch([
      route("GET", "/transactions/tx_1", (c) => {
        expect(c.url.searchParams.get("expand[]")).toBe("merchant");
        return { body: { transaction: transaction({ amount: -100 }) } };
      }),
    ]);
    const base = await start(f.fetch, [{ name: "x", handle: (tx) => void seen.push(tx.amount) }], true);
    await post(`${base}/webhooks/monzo/s3cret`, { type: "transaction.created", data: transaction({ amount: -999999 }) });
    await post(`${base}/webhooks/monzo/s3cret`, { type: "transaction.created", data: transaction({ id: "tx_forged" }) });
    await server!.idle();
    expect(seen).toEqual([-100]);
  });
});
