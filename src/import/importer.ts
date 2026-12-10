import type { Pool } from "../db/pool.js";
import { EXPORT_FORMAT, IMPORT_SOURCE, parseMonzoExport, type ImportedTransaction } from "./monzoExport.js";

export interface ImportSummary {
  accountId: string;
  rows: number;
  inserted: number;
  updated: number;
  /** Already stored from the API (whose copy is richer) or identical to a previous import. */
  unchanged: number;
  errors: Array<{ line: number; message: string }>;
  earliest: string | null;
  latest: string | null;
  dryRun: boolean;
}

/**
 * Import a Monzo CSV export (the auto-export Google Sheet, or the app's CSV) into the database.
 * Idempotent: rows are keyed by Monzo's transaction id. Imported rows never overwrite data that
 * came from the API, and later API syncs replace imported rows with the full API objects.
 */
export async function importMonzoExport(
  pool: Pool,
  csv: string,
  accountId: string,
  opts: { dryRun?: boolean } = {},
): Promise<ImportSummary> {
  const parsed = parseMonzoExport(csv);
  const txs = parsed.transactions;
  const created = txs.map((t) => t.created).sort();
  const summary: ImportSummary = {
    accountId,
    rows: txs.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    errors: parsed.errors,
    earliest: created[0] ?? null,
    latest: created.at(-1) ?? null,
    dryRun: Boolean(opts.dryRun),
  };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < txs.length; i += 500) {
      const batch = txs.slice(i, i + 500);
      const { rows } = await client.query<{ inserted: boolean }>(UPSERT_SQL, [JSON.stringify(batch.map((t) => toRecord(t, accountId)))]);
      for (const r of rows) r.inserted ? summary.inserted++ : summary.updated++;
    }
    summary.unchanged = txs.length - summary.inserted - summary.updated;
    await client.query(opts.dryRun ? "ROLLBACK" : "COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return summary;
}

function toRecord(t: ImportedTransaction, accountId: string) {
  return {
    id: t.id,
    account_id: accountId,
    created: t.created,
    amount: t.amount,
    currency: t.currency,
    local_amount: t.localAmount,
    local_currency: t.localCurrency,
    description: t.description,
    counterparty_name: t.counterpartyName,
    category: t.category,
    notes: t.notes,
    scheme: t.isPotTransfer ? "uk_retail_pot" : null,
    pot_name: t.potName,
    raw: { format: EXPORT_FORMAT, row: t.row },
  };
}

// One statement per batch: rows arrive as a JSON array. Exported transactions are treated as
// settled (the export has no settlement time); the next API sync corrects recent ones.
const UPSERT_SQL = `
INSERT INTO transactions (id, account_id, created, settled, amount, currency, local_amount, local_currency,
  description, counterparty_name, category, notes, scheme, pot_id, metadata, raw, source)
SELECT r.id, r.account_id, r.created, r.created, r.amount, r.currency, r.local_amount, r.local_currency,
  r.description, r.counterparty_name, r.category, r.notes, r.scheme,
  (SELECT p.id FROM pots p WHERE p.name = r.pot_name AND p.account_id = r.account_id ORDER BY p.deleted, p.updated DESC NULLS LAST LIMIT 1),
  '{}'::jsonb, r.raw, '${IMPORT_SOURCE}'
FROM jsonb_to_recordset($1::jsonb) AS r(
  id text, account_id text, created timestamptz, amount bigint, currency text, local_amount bigint,
  local_currency text, description text, counterparty_name text, category text, notes text, scheme text,
  pot_name text, raw jsonb)
ON CONFLICT (id) DO UPDATE SET account_id = excluded.account_id, created = excluded.created,
  settled = excluded.settled, amount = excluded.amount, currency = excluded.currency,
  local_amount = excluded.local_amount, local_currency = excluded.local_currency,
  description = excluded.description, counterparty_name = excluded.counterparty_name,
  category = excluded.category, notes = excluded.notes, scheme = excluded.scheme, pot_id = excluded.pot_id,
  raw = excluded.raw, changed_at = now()
WHERE transactions.source = '${IMPORT_SOURCE}' AND transactions.raw IS DISTINCT FROM excluded.raw
RETURNING (xmax = 0) AS inserted`;

/**
 * Which account imported rows belong to (the export does not say). An explicit id wins. Otherwise
 * it must be unambiguous: the only account stored, or (with none stored) the only account the
 * API lists. With a personal and a joint account the caller has to choose.
 */
export async function resolveImportAccount(pool: Pool, explicit: string | undefined, fromApi: () => Promise<string[]>): Promise<string> {
  if (explicit) return explicit;
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM accounts WHERE NOT closed ORDER BY created");
  let ids = rows.map((r) => r.id);
  if (ids.length === 0) ids = await fromApi().catch(() => []);
  if (ids.length === 1) return ids[0]!;
  throw new Error(
    ids.length > 1
      ? `You have several accounts (${ids.join(", ")}): choose which one this export is for.`
      : "Don't know which account this export belongs to. Connect Monzo first, or pass --account acc_...",
  );
}
