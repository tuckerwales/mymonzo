import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { TransactionRepository } from "../src/db/repository.js";
import { defaultSince, SyncScheduler, syncAccount } from "../src/db/sync.js";
import { WebhookDispatcher } from "../src/handlers/dispatcher.js";
import { persistTransaction } from "../src/handlers/persist.js";
import { silentLogger } from "../src/logger.js";
import { createMcpServer } from "../src/mcp/server.js";
import { AgentTools } from "../src/mcp/tools.js";
import { resolveAccounts } from "../src/monzo/accounts.js";
import { MonzoClient } from "../src/monzo/client.js";
import type { Account, Transaction } from "../src/monzo/types.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { ACCOUNTS, config, fakeFetch, route, tokens, transaction } from "./helpers.js";

describe("defaultSince", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  it("backfills 89 days when nothing is stored", () => {
    expect(defaultSince(undefined, 14, now)).toBe("2026-09-12T12:00:00.000Z");
  });
  it("re-reads the reconcile window, or from the newest stored transaction after downtime", () => {
    expect(defaultSince(new Date("2026-12-09T00:00:00Z"), 14, now)).toBe("2026-11-26T12:00:00.000Z");
    expect(defaultSince(new Date("2026-11-01T00:00:00Z"), 14, now)).toBe("2026-10-31T00:00:00.000Z");
    expect(defaultSince(new Date("2026-01-01T00:00:00Z"), 14, now)).toBe("2026-09-12T12:00:00.000Z");
  });
});

// Integration tests: run with TEST_DATABASE_URL pointing at a disposable database (its public schema is wiped).
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("postgres store", () => {
  let pool: Pool;
  let repo: TransactionRepository;
  let tools: AgentTools;

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    expect(await migrate(pool)).toEqual([1, 2, 3]);
    expect(await migrate(pool)).toEqual([]);
    repo = new TransactionRepository(pool);
    tools = new AgentTools(createPool(url!, { readOnly: true }));
  });
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE transactions, merchants, accounts, pots, balance_snapshots, sync_state");
  });

  const monzoWith = (routes: Parameters<typeof fakeFetch>[0]) => {
    const f = fakeFetch(routes);
    return { ...f, monzo: new MonzoClient({ tokenStore: new MemoryTokenStore(tokens()), baseUrl: "https://api.test", fetch: f.fetch }) };
  };

  it("upserts idempotently and only notifies on real changes", async () => {
    const tools2 = new AgentTools(pool);
    const waiting = tools2.waitForTransactions(3000, 200);
    await new Promise((r) => setTimeout(r, 100)); // let LISTEN register
    const tx = transaction({ settled: "" });
    expect(await repo.upsertTransaction(tx, "webhook")).toBe("inserted");
    expect(await repo.upsertTransaction(tx, "sync")).toBe("unchanged");
    expect(await repo.upsertTransaction({ ...tx, settled: "2026-12-11T09:00:00Z" }, "sync")).toBe("updated");
    const events = await waiting;
    expect(events.map((e) => [e.op, e.status, e.source])).toEqual([
      ["insert", "pending", "webhook"],
      ["update", "settled", "sync"],
    ]);
    expect(events[0]).toMatchObject({ id: "tx_1", amount: -7500, counterparty: "Waitrose", category: "groceries" });

    const { rows } = await pool.query("SELECT * FROM transactions_enriched");
    expect(rows[0]).toMatchObject({ status: "settled", amount_major: -75, is_spend: true, merchant_name: "Waitrose", direction: "out" });
  });

  it("classifies pot transfers, declines and income in the views", async () => {
    await repo.upsertTransaction(transaction({ id: "a", amount: -1000, created: "2026-12-01T10:00:00Z" }), "sync");
    await repo.upsertTransaction(transaction({ id: "b", amount: -2000, created: "2026-12-01T23:30:00Z", category: "eating_out" }), "sync");
    await repo.upsertTransaction(transaction({ id: "c", amount: -5000, metadata: { pot_id: "pot_1" }, merchant: null, category: "savings" }), "sync");
    await repo.upsertTransaction(transaction({ id: "d", amount: -900, decline_reason: "INSUFFICIENT_FUNDS" }), "sync");
    await repo.upsertTransaction(transaction({ id: "e", amount: 250000, merchant: null, counterparty: { name: "Employer Ltd" }, category: "income" }), "sync");

    const { rows } = await pool.query("SELECT local_date::text, spent_major, transaction_count FROM daily_spending ORDER BY 1");
    // 23:30 UTC on 1 Dec is still 1 Dec in London (GMT in winter).
    expect(rows.find((r) => r.local_date === "2026-12-01")).toMatchObject({ spent_major: 30, transaction_count: 2 });
    const statuses = await pool.query("SELECT id, status, is_spend, is_pot_transfer, counterparty_name FROM transactions_enriched ORDER BY id");
    expect(statuses.rows.map((r) => [r.id, r.status, r.is_spend, r.is_pot_transfer])).toEqual([
      ["a", "pending", true, false],
      ["b", "pending", true, false],
      ["c", "pending", false, true],
      ["d", "declined", false, false],
      ["e", "pending", false, false],
    ]);
    expect(statuses.rows.find((r) => r.id === "e")!.counterparty_name).toBe("Employer Ltd");

    const summary = await tools.spendingSummary({ group_by: "category" });
    expect(summary.rows).toEqual([
      { category: "eating_out", currency: "GBP", spent: 20, transactions: 1, average: 20 },
      { category: "groceries", currency: "GBP", spent: 10, transactions: 1, average: 10 },
    ]);

    const search = await tools.searchTransactions({ text: "employer" });
    expect(search.rows.map((r) => r.id)).toEqual(["e"]);
    expect((await tools.searchTransactions({ min_amount: 15, direction: "out" })).rows.map((r) => r.id)).toEqual(["b"]);
    expect((await tools.searchTransactions({ include_pot_transfers: true, category: "savings" })).rows.map((r) => r.id)).toEqual(["c"]);
    expect((await tools.searchTransactions({ status: "declined" })).rows.map((r) => r.id)).toEqual(["d"]);
  });

  it("keeps agent SQL read-only and single-statement", async () => {
    await repo.upsertTransaction(transaction(), "sync");
    expect((await tools.runSql("SELECT count(*)::int AS n FROM transactions")).rows).toEqual([{ n: 1 }]);
    await expect(tools.runSql("DELETE FROM transactions")).rejects.toThrow(/read-only/);
    await expect(tools.runSql("COMMIT; DELETE FROM transactions")).rejects.toThrow(/multiple commands/);
    // Even with a pool that is not read-only by default, the tool's own transaction is.
    await expect(new AgentTools(pool).runSql("UPDATE transactions SET notes = 'x'")).rejects.toThrow(/read-only/);
    await expect(new AgentTools(pool, { statementTimeoutMs: 100 }).runSql("SELECT pg_sleep(1)")).rejects.toThrow(/timeout/);
    expect((await pool.query("SELECT count(*)::int AS n FROM transactions")).rows[0].n).toBe(1);

    const r = await tools.runSql("SELECT generate_series(1, 10) AS n", 3);
    expect(r).toMatchObject({ row_count: 10, truncated: true, columns: ["n"] });
    expect(r.rows).toHaveLength(3);

    const schema = await tools.describeDatabase();
    expect(schema[0]!.name).toBe("transactions_enriched");
    const txTable = schema.find((t) => t.name === "transactions")!;
    expect(txTable.columns.find((c) => c.name === "amount")!.comment).toMatch(/pence/);
  });

  it("syncs pages of transactions, pots and balance from the API", async () => {
    const all = Array.from({ length: 150 }, (_, i) =>
      transaction({ id: `tx_${String(i).padStart(3, "0")}`, created: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString() }),
    );
    const { monzo, calls } = monzoWith([
      route("GET", "/accounts", () => ({ body: { accounts: [{ id: "acc_1", type: "uk_retail", description: "Me", currency: "GBP", closed: false, created: "2020-01-01T00:00:00Z" }] } })),
      route("GET", "/transactions", (c) => {
        const since = c.url.searchParams.get("since");
        const start = since?.startsWith("tx_") ? all.findIndex((t) => t.id === since) + 1 : 0;
        return { body: { transactions: all.slice(start, start + Number(c.url.searchParams.get("limit"))) } };
      }),
      route("GET", "/pots", () => ({ body: { pots: [{ id: "pot_1", name: "Holiday", style: "beach", balance: 12345, currency: "GBP", goal_amount: 100000, created: "2025-01-01T00:00:00Z", updated: "", deleted: false }] } })),
      route("GET", "/balance", () => ({ body: { balance: 50000, total_balance: 62345, currency: "GBP", spend_today: 1200 } })),
    ]);

    const r = await syncAccount(monzo, repo, "acc_1", { since: "2026-11-01T00:00:00Z" });
    expect(r).toMatchObject({ fetched: 150, inserted: 150, updated: 0 });
    const txCalls = calls.filter((c) => c.url.pathname === "/transactions");
    expect(txCalls.map((c) => c.url.searchParams.get("since"))).toEqual(["2026-11-01T00:00:00Z", "tx_099"]);
    expect(txCalls[0]!.url.searchParams.get("expand[]")).toBe("merchant");

    const again = await syncAccount(monzo, repo, "acc_1", { since: "2026-11-01T00:00:00Z" });
    expect(again).toMatchObject({ fetched: 150, inserted: 0, updated: 0 });

    const overview = await tools.accountOverview();
    expect(overview.balances).toMatchObject([{ account_id: "acc_1", balance_major: 500, total_balance_major: 623.45 }]);
    expect(overview.pots).toMatchObject([{ name: "Holiday", balance_major: 123.45, goal_major: 1000 }]);
    expect(overview.coverage).toMatchObject([{ account_id: "acc_1", transactions: 150 }]);
    expect(overview.sync).toMatchObject([{ account_id: "acc_1", last_sync_count: 150, last_error: null }]);
  });

  it("stores webhook transactions through the dispatcher", async () => {
    const { monzo } = monzoWith([route("GET", "/balance", () => ({ body: { balance: 1, total_balance: 2, currency: "GBP", spend_today: 3 } }))]);
    const d = new WebhookDispatcher({ monzo, config: config(), log: silentLogger }).onTransaction(persistTransaction(repo));
    const result = await d.dispatch({ type: "transaction.created", data: transaction({ id: "tx_hook" }) });
    expect(result.failures).toEqual([]);
    const { rows } = await pool.query("SELECT id, source FROM transactions");
    expect(rows).toEqual([{ id: "tx_hook", source: "webhook" }]);
    expect((await pool.query("SELECT balance FROM latest_balances")).rows).toEqual([{ balance: 1 }]);
  });

  it("treats money moved between your own accounts as neither spending nor income", async () => {
    await repo.upsertAccount({ ...ACCOUNTS[2]!, id: "acc_1", account_number: "11112222", sort_code: "040004" } as Account);
    await repo.upsertAccount({ ...ACCOUNTS[0]!, id: "acc_j", account_number: "33334444", sort_code: "040004" } as Account);
    const transfer = (o: Partial<Transaction>) => transaction({ merchant: null, category: "transfers", scheme: "payport_faster_payments", ...o });
    const at = "2026-12-05T09:00:00Z";
    // Personal -> joint, with the joint account's details on the outgoing side.
    await repo.upsertTransaction(transfer({ id: "tx_out", amount: -50000, created: at, counterparty: { account_number: "33334444", sort_code: "04-00-04", name: "Joint" } as any }), "sync");
    // The joint side carries no usable counterparty, so it is matched by amount and time.
    await repo.upsertTransaction(transfer({ id: "tx_in", account_id: "acc_j", amount: 50000, created: "2026-12-05T09:00:03Z" }), "sync");
    // A partner paying the same amount into the joint account at the same time, and rent paid to a stranger.
    await repo.upsertTransaction(transfer({ id: "tx_partner", account_id: "acc_j", amount: 50000, created: "2026-12-05T09:00:01Z", counterparty: { account_number: "99998888", sort_code: "201010", name: "Sam" } as any }), "sync");
    await repo.upsertTransaction(transfer({ id: "tx_rent", account_id: "acc_j", amount: -90000, created: "2026-12-06T10:00:00Z" }), "sync");
    // A card payment of the same size as a transfer is still spending.
    await repo.upsertTransaction(transaction({ id: "tx_card", amount: -50000, created: "2026-12-05T09:01:00Z" }), "webhook");

    const { rows } = await pool.query("SELECT id, account_name, is_internal_transfer, is_spend FROM transactions_enriched ORDER BY id");
    expect(rows).toEqual([
      { id: "tx_card", account_name: "Personal", is_internal_transfer: false, is_spend: true },
      { id: "tx_in", account_name: "Joint", is_internal_transfer: true, is_spend: false },
      { id: "tx_out", account_name: "Personal", is_internal_transfer: true, is_spend: false },
      { id: "tx_partner", account_name: "Joint", is_internal_transfer: false, is_spend: false },
      { id: "tx_rent", account_name: "Joint", is_internal_transfer: false, is_spend: true },
    ]);
    expect((await pool.query("SELECT owners FROM account_names WHERE id = 'acc_j'")).rows[0].owners).toBe("Alex & Sam");
  });

  it("syncs every account, and one failing account does not stop the others", async () => {
    const { monzo } = monzoWith([
      route("GET", "/accounts", () => ({ body: { accounts: [{ ...ACCOUNTS[2], id: "acc_1" }, { ...ACCOUNTS[0], id: "acc_j" }] } })),
      route("GET", "/transactions", (c) => c.url.searchParams.get("account_id") === "acc_j"
        ? { status: 403, body: { code: "forbidden.insufficient_permissions", message: "Approve in app" } }
        : { body: { transactions: [transaction({ id: "tx_p" })] } }),
      route("GET", "/pots", () => ({ body: { pots: [] } })),
      route("GET", "/balance", () => ({ body: { balance: 1, total_balance: 1, currency: "GBP", spend_today: 0 } })),
    ]);
    const scheduler = new SyncScheduler({
      monzo, repo, log: silentLogger, intervalMs: 0, reconcileDays: 14,
      accounts: () => resolveAccounts(monzo, config()),
    });
    await scheduler.runOnce();
    const { rows } = await pool.query("SELECT account_id, last_sync_count, last_error IS NOT NULL AS failed FROM sync_state ORDER BY account_id");
    expect(rows).toEqual([
      { account_id: "acc_1", last_sync_count: 1, failed: false },
      { account_id: "acc_j", last_sync_count: null, failed: true },
    ]);
  });

  it("serves the tools over MCP", async () => {
    await repo.upsertTransaction(transaction(), "sync");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(tools);
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);

    const { tools: list } = await client.listTools();
    expect(list.map((t) => t.name).sort()).toEqual([
      "account_overview", "describe_database", "run_sql", "search_transactions", "spending_summary", "wait_for_transactions",
    ]);
    const res = await client.callTool({ name: "search_transactions", arguments: { text: "waitrose" } });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(body.rows[0]).toMatchObject({ id: "tx_1", amount_major: -75, counterparty_name: "Waitrose" });

    const bad = await client.callTool({ name: "run_sql", arguments: { sql: "DROP TABLE transactions" } });
    expect(bad.isError).toBe(true);
    await client.close();
  });
});
