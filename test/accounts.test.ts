import { describe, expect, it } from "vitest";
import { accountLabel, ensureWebhooks, resolveAccounts } from "../src/monzo/accounts.js";
import { MonzoClient } from "../src/monzo/client.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { ACCOUNTS, fakeFetch, route, tokens } from "./helpers.js";


function client(routes: Parameters<typeof fakeFetch>[0] = []) {
  const f = fakeFetch([route("GET", "/accounts", () => ({ body: { accounts: ACCOUNTS } })), ...routes]);
  return { ...f, monzo: new MonzoClient({ tokenStore: new MemoryTokenStore(tokens()), baseUrl: "https://api.test", fetch: f.fetch }) };
}

describe("accounts", () => {
  it("uses open personal and joint accounts by default, personal first", async () => {
    const { monzo } = client();
    const ids = (await resolveAccounts(monzo, { accountIds: undefined, accountTypes: ["uk_retail", "uk_retail_joint"] })).map((a) => a.id);
    expect(ids).toEqual(["acc_me", "acc_joint"]);
  });

  it("honours MONZO_ACCOUNT_IDS and MONZO_ACCOUNT_TYPES", async () => {
    const { monzo } = client();
    expect((await resolveAccounts(monzo, { accountIds: ["acc_joint"], accountTypes: [] })).map((a) => a.id)).toEqual(["acc_joint"]);
    expect((await resolveAccounts(monzo, { accountIds: undefined, accountTypes: ["uk_business"] })).map((a) => a.id)).toEqual(["acc_biz"]);
    await expect(resolveAccounts(monzo, { accountIds: ["acc_nope"], accountTypes: [] })).rejects.toThrow(/not one of this login's accounts/);
    await expect(resolveAccounts(monzo, { accountIds: undefined, accountTypes: ["uk_prepaid"] })).rejects.toThrow(/No open accounts/);
  });

  it("names accounts for people", () => {
    expect(accountLabel(ACCOUNTS[2]!)).toBe("Personal");
    expect(accountLabel(ACCOUNTS[0]!)).toBe("Joint (Alex & Sam)");
    expect(accountLabel(ACCOUNTS[3]!)).toBe("Business");
  });

  it("registers one webhook per account, reusing existing ones", async () => {
    const url = "https://money.example/webhooks/monzo/s3cret";
    const { monzo, calls } = client([
      route("GET", "/webhooks", (c) => ({
        body: { webhooks: c.url.searchParams.get("account_id") === "acc_me" ? [{ id: "wh_existing", account_id: "acc_me", url }] : [] },
      })),
      route("POST", "/webhooks", (c) => ({ body: { webhook: { id: "wh_new", account_id: new URLSearchParams(c.body).get("account_id"), url } } })),
    ]);
    expect(await ensureWebhooks(monzo, ["acc_me", "acc_joint"], url)).toEqual([
      { accountId: "acc_me", webhookId: "wh_existing", created: false },
      { accountId: "acc_joint", webhookId: "wh_new", created: true },
    ]);
    expect(calls.filter((c) => c.method === "POST").map((c) => new URLSearchParams(c.body).get("account_id"))).toEqual(["acc_joint"]);
  });
});
