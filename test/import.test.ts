import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseCsv } from "../src/import/csv.js";
import { importMonzoExport, resolveImportAccount } from "../src/import/importer.js";
import { categoryId, parseMonzoExport, toMinorUnits, ukLocalToUtc } from "../src/import/monzoExport.js";
import { migrate } from "../src/db/migrations.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { TransactionRepository } from "../src/db/repository.js";
import { AgentTools } from "../src/mcp/tools.js";
import { transaction } from "./helpers.js";

const fixture = readFileSync(new URL("./fixtures/monzo-export.csv", import.meta.url), "utf8");

describe("CSV and export parsing", () => {
  it("parses quoted fields with commas, quotes and newlines", () => {
    expect(parseCsv('﻿a,"b,c","say ""hi""\nthere"\r\n1,,3')).toEqual([["a", "b,c", 'say "hi"\nthere'], ["1", "", "3"]]);
  });

  it("converts amounts exactly", () => {
    expect(toMinorUnits("-12.05", 2)).toBe(-1205);
    expect(toMinorUnits("2,500.00", 2)).toBe(250000);
    expect(toMinorUnits("0.1", 2)).toBe(10);
    expect(toMinorUnits("-1500", 0)).toBe(-1500);
    expect(() => toMinorUnits("abc", 2)).toThrow();
    expect(() => toMinorUnits("1.234", 2)).toThrow(/decimal places/);
  });

  it("reads UK local dates and times, including summer time", () => {
    expect(ukLocalToUtc("15/01/2024", "08:30:00")).toBe("2024-01-15T08:30:00.000Z");
    expect(ukLocalToUtc("01/07/2024", "00:30:00")).toBe("2024-06-30T23:30:00.000Z");
    expect(ukLocalToUtc("2024-07-01", "12:00")).toBe("2024-07-01T11:00:00.000Z");
    expect(categoryId("Eating out")).toBe("eating_out");
  });

  it("maps every column of the export", () => {
    const r = parseMonzoExport(`Some intro text\n\n${fixture}`);
    expect(r.transactions).toHaveLength(5);
    expect(r.errors).toEqual([{ line: 9, message: 'invalid date "31/02/2024"' }].map((e) => ({ ...e, message: expect.stringMatching(/31\/02\/2024/) })));
    const [coffee, grocer, pot, euro, salary] = r.transactions;
    expect(coffee).toMatchObject({ id: "tx_00009ImportWinter01", amount: -340, category: "eating_out", counterpartyName: "Bean There Coffee", isPotTransfer: false });
    expect(grocer!.notes).toBe('Snacks, drinks and "treats"\nfor the trip');
    expect(grocer!.created).toBe("2024-06-30T23:30:00.000Z");
    expect(pot).toMatchObject({ isPotTransfer: true, potName: "Holiday", amount: -5000 });
    expect(euro).toMatchObject({ amount: -862, localAmount: -1000, localCurrency: "EUR" });
    expect(salary).toMatchObject({ amount: 250000, category: "income" });
  });

  it("supports the Money In / Money Out layout and rejects other files", () => {
    const csv = "Transaction ID,Date,Time,Type,Name,Category,Currency,Money Out,Money In\ntx_1a,01/01/2024,10:00:00,Card payment,A,General,GBP,-4.20,\ntx_2b,01/01/2024,11:00:00,Faster payment,B,Income,GBP,,10.00";
    expect(parseMonzoExport(csv).transactions.map((t) => t.amount)).toEqual([-420, 1000]);
    expect(() => parseMonzoExport("Date,Amount\n01/01/2024,1")).toThrow(/doesn't look like a Monzo export/);
    expect(() => parseMonzoExport("Transaction ID,Date,Time\ntx_1,01/01/2024,10:00")).toThrow(/missing columns/);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("importing into Postgres", () => {
  let pool: Pool;
  let repo: TransactionRepository;

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await migrate(pool);
    repo = new TransactionRepository(pool);
  });
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE transactions, merchants, accounts, pots, balance_snapshots, sync_state");
  });

  it("imports idempotently, links pots, and stays quiet on the live channel", async () => {
    await repo.upsertPots("acc_1", [{ id: "pot_hol", name: "Holiday", style: "", balance: 0, currency: "GBP", created: "", updated: "", deleted: false }]);
    const tools = new AgentTools(pool);
    const listening = tools.waitForTransactions(800, 100);
    await new Promise((r) => setTimeout(r, 100));

    const dry = await importMonzoExport(pool, fixture, "acc_1", { dryRun: true });
    expect(dry).toMatchObject({ rows: 5, inserted: 5, dryRun: true });
    expect((await pool.query("SELECT count(*)::int AS n FROM transactions")).rows[0].n).toBe(0);

    const first = await importMonzoExport(pool, fixture, "acc_1");
    expect(first).toMatchObject({ rows: 5, inserted: 5, updated: 0, unchanged: 0, earliest: "2024-01-15T08:30:00.000Z" });
    expect(first.errors).toHaveLength(1);
    expect(await importMonzoExport(pool, fixture, "acc_1")).toMatchObject({ inserted: 0, updated: 0, unchanged: 5 });
    expect(await listening).toEqual([]);

    const { rows } = await pool.query("SELECT id, status, is_spend, is_pot_transfer, pot_id, pot_name, merchant_emoji, local_date::text FROM transactions_enriched ORDER BY created");
    expect(rows.map((r) => [r.status, r.is_spend, r.is_pot_transfer])).toEqual([
      ["settled", true, false], ["settled", true, false], ["settled", false, true], ["settled", true, false], ["settled", false, false],
    ]);
    expect(rows[1]).toMatchObject({ merchant_emoji: "🛒", local_date: "2024-07-01" });
    expect(rows[2]).toMatchObject({ pot_id: "pot_hol", pot_name: "Holiday" });
  });

  it("never overwrites API data, and API data replaces imported rows", async () => {
    // Already known from the API: the import leaves it alone.
    await repo.upsertTransaction(transaction({ id: "tx_00009ImportWinter01", amount: -340, notes: "from api" }), "sync");
    const r = await importMonzoExport(pool, fixture, "acc_1");
    expect(r).toMatchObject({ inserted: 4, unchanged: 1 });
    const kept = await pool.query("SELECT notes, source FROM transactions WHERE id = 'tx_00009ImportWinter01'");
    expect(kept.rows[0]).toEqual({ notes: "from api", source: "sync" });

    // Imported first, then seen by the API: the API's copy wins.
    expect(await repo.upsertTransaction(transaction({ id: "tx_00009ImportSalary5", amount: 250000 }), "sync")).toBe("updated");
    expect((await pool.query("SELECT source FROM transactions WHERE id = 'tx_00009ImportSalary5'")).rows[0].source).toBe("sync");
  });

  it("works out which account an export belongs to", async () => {
    const fallback = async () => ["acc_api"];
    expect(await resolveImportAccount(pool, "acc_explicit", fallback)).toBe("acc_explicit");
    expect(await resolveImportAccount(pool, undefined, fallback)).toBe("acc_api");
    await repo.upsertAccount({ id: "acc_only", type: "uk_retail", description: "", currency: "GBP", country_code: "GB", closed: false, created: "2020-01-01T00:00:00Z", owners: [] });
    expect(await resolveImportAccount(pool, undefined, fallback)).toBe("acc_only");
    await repo.upsertAccount({ id: "acc_two", type: "uk_retail_joint", description: "", currency: "GBP", country_code: "GB", closed: false, created: "2021-01-01T00:00:00Z", owners: [] });
    await expect(resolveImportAccount(pool, undefined, async () => { throw new Error("offline"); })).rejects.toThrow(/several accounts/);
  });
});
