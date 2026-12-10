import { counterpartyName, merchantOf } from "../monzo/transactions.js";
import type { Account, Balance, Pot, Transaction } from "../monzo/types.js";
import type { Pool } from "./pool.js";

export type TransactionSource = "webhook" | "sync";
/** What an upsert did: inserted a new row, changed an existing one, or found it identical. */
export type UpsertOutcome = "inserted" | "updated" | "unchanged";

/** Monzo uses "" for "not set" on timestamps such as `settled`. */
function ts(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Writes Monzo API objects into Postgres. Every write is an idempotent upsert. */
export class TransactionRepository {
  constructor(readonly pool: Pool) {}

  async upsertAccount(a: Account): Promise<void> {
    await this.pool.query(
      `INSERT INTO accounts (id, type, description, currency, closed, created, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET type = excluded.type, description = excluded.description,
         currency = excluded.currency, closed = excluded.closed, created = excluded.created,
         raw = excluded.raw, synced_at = now()`,
      [a.id, a.type, a.description ?? "", a.currency, a.closed, ts(a.created), a],
    );
  }

  async upsertPots(accountId: string, pots: Pot[]): Promise<void> {
    for (const p of pots) {
      await this.pool.query(
        `INSERT INTO pots (id, account_id, name, style, balance, currency, goal_amount, deleted, created, updated, raw)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET account_id = excluded.account_id, name = excluded.name,
           style = excluded.style, balance = excluded.balance, currency = excluded.currency,
           goal_amount = excluded.goal_amount, deleted = excluded.deleted, created = excluded.created,
           updated = excluded.updated, raw = excluded.raw, synced_at = now()`,
        [p.id, accountId, p.name, p.style ?? null, p.balance, p.currency, p.goal_amount ?? null, p.deleted,
          ts(p.created), ts(p.updated), p],
      );
    }
  }

  async recordBalance(accountId: string, b: Balance): Promise<void> {
    await this.pool.query(
      `INSERT INTO balance_snapshots (account_id, balance, total_balance, spend_today, currency)
       VALUES ($1, $2, $3, $4, $5)`,
      [accountId, b.balance, b.total_balance, b.spend_today, b.currency],
    );
  }

  /**
   * Insert or update a transaction (and its merchant, when expanded). A row is only rewritten when
   * Monzo's copy actually changed, so the NOTIFY trigger fires for real changes only.
   */
  async upsertTransaction(tx: Transaction, source: TransactionSource): Promise<UpsertOutcome> {
    const merchant = merchantOf(tx);
    if (merchant) {
      await this.pool.query(
        `INSERT INTO merchants (id, group_id, name, category, logo, emoji, online, atm, address, raw)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET group_id = excluded.group_id, name = excluded.name,
           category = excluded.category, logo = excluded.logo, emoji = excluded.emoji,
           online = excluded.online, atm = excluded.atm, address = excluded.address,
           raw = excluded.raw, synced_at = now()
         WHERE merchants.raw IS DISTINCT FROM excluded.raw`,
        [merchant.id, merchant.group_id ?? null, merchant.name ?? "", merchant.category ?? null,
          merchant.logo || null, merchant.emoji || null, merchant.online ?? null, merchant.atm ?? null,
          merchant.address ? JSON.stringify(merchant.address) : null, merchant],
      );
    }
    const merchantId = merchant?.id ?? (typeof tx.merchant === "string" && tx.merchant ? tx.merchant : null);

    const { rows } = await this.pool.query<{ inserted: boolean }>(
      `INSERT INTO transactions (id, account_id, created, settled, updated, amount, currency, local_amount,
         local_currency, description, counterparty_name, merchant_id, category, notes, is_load,
         decline_reason, scheme, pot_id, metadata, counterparty, raw, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
       ON CONFLICT (id) DO UPDATE SET account_id = excluded.account_id, created = excluded.created,
         settled = excluded.settled, updated = excluded.updated, amount = excluded.amount,
         currency = excluded.currency, local_amount = excluded.local_amount,
         local_currency = excluded.local_currency, description = excluded.description,
         counterparty_name = excluded.counterparty_name, merchant_id = excluded.merchant_id,
         category = excluded.category, notes = excluded.notes, is_load = excluded.is_load,
         decline_reason = excluded.decline_reason, scheme = excluded.scheme, pot_id = excluded.pot_id,
         metadata = excluded.metadata, counterparty = excluded.counterparty, raw = excluded.raw,
         source = excluded.source, changed_at = now()
       WHERE transactions.raw IS DISTINCT FROM excluded.raw
       RETURNING (xmax = 0) AS inserted`,
      [
        tx.id,
        tx.account_id,
        tx.created,
        ts(tx.settled),
        ts(tx.updated),
        tx.amount,
        tx.currency,
        tx.local_amount ?? null,
        tx.local_currency || null,
        tx.description ?? "",
        counterpartyName(tx),
        merchantId,
        tx.category ?? "",
        tx.notes ?? "",
        Boolean(tx.is_load),
        tx.decline_reason || null,
        tx.scheme || null,
        tx.metadata?.pot_id || null,
        tx.metadata ?? {},
        tx.counterparty && Object.keys(tx.counterparty).length ? tx.counterparty : null,
        tx,
        source,
      ],
    );
    const row = rows[0];
    if (!row) return "unchanged";
    return row.inserted ? "inserted" : "updated";
  }

  async latestTransactionCreated(accountId: string): Promise<Date | undefined> {
    const { rows } = await this.pool.query<{ created: Date | null }>(
      "SELECT max(created) AS created FROM transactions WHERE account_id = $1",
      [accountId],
    );
    return rows[0]?.created ?? undefined;
  }

  async recordSync(accountId: string, result: { since: string | undefined; count: number } | { error: string }) {
    if ("error" in result) {
      await this.pool.query(
        `INSERT INTO sync_state (account_id, last_error, last_error_at) VALUES ($1, $2, now())
         ON CONFLICT (account_id) DO UPDATE SET last_error = excluded.last_error, last_error_at = now()`,
        [accountId, result.error],
      );
      return;
    }
    await this.pool.query(
      `INSERT INTO sync_state (account_id, last_sync_at, last_sync_since, last_sync_count) VALUES ($1, now(), $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET last_sync_at = now(), last_sync_since = excluded.last_sync_since,
         last_sync_count = excluded.last_sync_count, last_error = NULL, last_error_at = NULL`,
      [accountId, result.since ?? null, result.count],
    );
  }
}
