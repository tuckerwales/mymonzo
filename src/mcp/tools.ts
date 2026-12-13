import { TRANSACTIONS_CHANNEL } from "../db/migrations.js";
import type { Pool } from "../db/pool.js";

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  truncated: boolean;
}

export interface SearchFilters {
  text?: string;
  category?: string;
  from?: string;
  to?: string;
  /** Pounds, compared against the absolute amount. */
  min_amount?: number;
  max_amount?: number;
  direction?: "in" | "out";
  status?: "pending" | "settled" | "declined";
  include_pot_transfers?: boolean;
  account_id?: string;
  limit?: number;
  offset?: number;
}

/** WHERE clause (against transactions_enriched) and parameters for a set of search filters. */
export function transactionFilter(f: SearchFilters): { where: string; values: unknown[] } {
  const clauses: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, value: unknown) => {
    values.push(value);
    clauses.push(sql.replaceAll("$?", `$${values.length}`));
  };
  if (f.text) add("(counterparty_name ILIKE $? OR description ILIKE $? OR notes ILIKE $? OR merchant_name ILIKE $?)", `%${f.text.replace(/[\\%_]/g, "\\$&")}%`);
  if (f.category) add("category = $?", f.category);
  if (f.from) add("created >= $?::timestamptz", f.from);
  if (f.to) add("created < $?::timestamptz", f.to);
  if (f.min_amount !== undefined) add("abs(amount) >= $?", Math.round(f.min_amount * 100));
  if (f.max_amount !== undefined) add("abs(amount) <= $?", Math.round(f.max_amount * 100));
  if (f.direction) add("direction = $?", f.direction);
  if (f.status) add("status = $?", f.status);
  if (f.account_id) add("account_id = $?", f.account_id);
  if (!f.include_pot_transfers) clauses.push("NOT is_pot_transfer");
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", values };
}

export type SummaryGrouping = "category" | "merchant" | "day" | "week" | "month";

export interface TransactionEvent {
  op: "insert" | "update";
  id: string;
  account_id: string;
  created: string;
  amount: number;
  currency: string;
  counterparty: string;
  category: string;
  status: string;
  source: string;
}

const SEARCH_COLUMNS = `id, created, local_date, status, amount_major, currency, direction, counterparty_name,
  category, notes, description, merchant_city, local_amount, local_currency, decline_reason, pot_name, account_id,
  account_name, is_internal_transfer`;

/**
 * Database operations exposed to agents. Everything runs in a READ ONLY transaction with a
 * statement timeout, so an agent cannot change or lock up the data.
 */
export class AgentTools {
  constructor(
    private readonly pool: Pool,
    private readonly opts: { statementTimeoutMs?: number; maxRows?: number } = {},
  ) {}

  private get maxRows() {
    return this.opts.maxRows ?? 500;
  }

  private async readOnly<T>(fn: (q: (text: string, values?: unknown[]) => Promise<{ rows: any[]; fields: { name: string }[] }>) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(this.opts.statementTimeoutMs ?? 15_000)}`);
      // Extended protocol: exactly one statement per call, so "COMMIT; DELETE ..." cannot escape the transaction.
      return await fn((text, values) => client.query({ text, values, queryMode: "extended" } as never));
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  /** Run one read-only SQL statement. */
  async runSql(sql: string, maxRows = 200): Promise<QueryResult> {
    const limit = Math.min(Math.max(1, maxRows), this.maxRows);
    return this.readOnly(async (q) => {
      const res = await q(sql);
      const rows = res.rows ?? [];
      return {
        columns: (res.fields ?? []).map((f) => f.name),
        rows: rows.slice(0, limit),
        row_count: rows.length,
        truncated: rows.length > limit,
      };
    });
  }

  /** Tables and views with their columns and the documentation comments on them. */
  async describeDatabase(): Promise<Array<{ name: string; kind: string; comment: string | null; columns: Array<{ name: string; type: string; comment: string | null }> }>> {
    return this.readOnly(async (q) => {
      const { rows } = await q(`
        SELECT c.relname AS table_name,
               CASE c.relkind WHEN 'v' THEN 'view' ELSE 'table' END AS kind,
               obj_description(c.oid, 'pg_class') AS table_comment,
               a.attname AS column_name,
               format_type(a.atttypid, a.atttypmod) AS column_type,
               col_description(c.oid, a.attnum) AS column_comment
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'v') AND c.relname <> 'schema_migrations'
        ORDER BY (c.relname = 'transactions_enriched') DESC, c.relkind DESC, c.relname, a.attnum`);
      const byName = new Map<string, { name: string; kind: string; comment: string | null; columns: Array<{ name: string; type: string; comment: string | null }> }>();
      for (const r of rows) {
        let t = byName.get(r.table_name);
        if (!t) byName.set(r.table_name, (t = { name: r.table_name, kind: r.kind, comment: r.table_comment, columns: [] }));
        t.columns.push({ name: r.column_name, type: r.column_type, comment: r.column_comment });
      }
      return [...byName.values()];
    });
  }

  async searchTransactions(f: SearchFilters): Promise<QueryResult> {
    const { where, values } = transactionFilter(f);
    const limit = Math.min(Math.max(1, f.limit ?? 50), this.maxRows);
    values.push(limit + 1, Math.max(0, f.offset ?? 0));
    const sql = `SELECT ${SEARCH_COLUMNS} FROM transactions_enriched ${where}
      ORDER BY created DESC, id LIMIT $${values.length - 1} OFFSET $${values.length}`;
    return this.readOnly(async (q) => {
      const res = await q(sql, values);
      return {
        columns: res.fields.map((x) => x.name),
        rows: res.rows.slice(0, limit),
        row_count: Math.min(res.rows.length, limit),
        truncated: res.rows.length > limit,
      };
    });
  }

  /** Spending (money out, excluding declines and pot transfers) grouped by category, merchant or period. */
  async spendingSummary(opts: { group_by: SummaryGrouping; from?: string; to?: string; account_id?: string; limit?: number }): Promise<QueryResult> {
    const key: Record<SummaryGrouping, string> = {
      category: "category",
      merchant: "counterparty_name",
      day: "local_date",
      week: "date_trunc('week', local_date)::date",
      month: "date_trunc('month', local_date)::date",
    };
    const expr = key[opts.group_by];
    if (!expr) throw new Error(`group_by must be one of ${Object.keys(key).join(", ")}`);
    const values: unknown[] = [opts.from ?? null, opts.to ?? null, opts.account_id ?? null];
    const byPeriod = ["day", "week", "month"].includes(opts.group_by);
    const limit = Math.min(Math.max(1, opts.limit ?? 100), this.maxRows);
    values.push(limit);
    const sql = `SELECT ${expr} AS ${opts.group_by}, currency,
        round(-sum(amount) / 100.0, 2) AS spent,
        count(*) AS transactions,
        round(-avg(amount) / 100.0, 2) AS average
      FROM transactions_enriched
      WHERE is_spend
        AND ($1::timestamptz IS NULL OR created >= $1::timestamptz)
        AND ($2::timestamptz IS NULL OR created < $2::timestamptz)
        AND ($3::text IS NULL OR account_id = $3::text)
      GROUP BY 1, currency
      ORDER BY ${byPeriod ? "1 DESC" : "spent DESC"}
      LIMIT $4`;
    return this.readOnly(async (q) => {
      const res = await q(sql, values);
      return { columns: res.fields.map((x) => x.name), rows: res.rows, row_count: res.rows.length, truncated: res.rows.length === limit };
    });
  }

  /** Balances, pots, data coverage and sync health in one call. */
  async accountOverview(): Promise<Record<string, unknown>> {
    return this.readOnly(async (q) => {
      const [accounts, balances, pots, coverage, sync] = await Promise.all([
        q("SELECT id, type, name, owners, currency, closed FROM account_names ORDER BY CASE type WHEN 'uk_retail' THEN 0 WHEN 'uk_retail_joint' THEN 1 ELSE 2 END"),
        q("SELECT account_id, balance_major, total_balance_major, round(spend_today / 100.0, 2) AS spend_today_major, currency, taken_at FROM latest_balances"),
        q("SELECT account_id, name, round(balance / 100.0, 2) AS balance_major, round(goal_amount / 100.0, 2) AS goal_major, currency FROM pots WHERE NOT deleted ORDER BY balance DESC"),
        q(`SELECT account_id, count(*) AS transactions, min(created) AS earliest, max(created) AS latest,
                  count(*) FILTER (WHERE status = 'pending') AS pending
           FROM transactions_enriched GROUP BY account_id`),
        q("SELECT account_id, last_sync_at, last_sync_count, last_error, last_error_at FROM sync_state"),
      ]);
      return { accounts: accounts.rows, balances: balances.rows, pots: pots.rows, coverage: coverage.rows, sync: sync.rows };
    });
  }

  /**
   * Block until transactions are inserted or change (via LISTEN on the NOTIFY channel), or the
   * timeout passes. Returns the events seen, collecting for a short moment after the first one.
   */
  async waitForTransactions(timeoutMs: number, settleMs = 1500): Promise<TransactionEvent[]> {
    const client = await this.pool.connect();
    const events: TransactionEvent[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        let settle: NodeJS.Timeout | undefined;
        const timeout = setTimeout(resolve, timeoutMs);
        client.on("notification", (msg) => {
          if (msg.channel !== TRANSACTIONS_CHANNEL || !msg.payload) return;
          try {
            events.push(JSON.parse(msg.payload) as TransactionEvent);
          } catch {
            return;
          }
          if (!settle) {
            clearTimeout(timeout);
            settle = setTimeout(resolve, settleMs);
          }
        });
        client.query(`LISTEN ${TRANSACTIONS_CHANNEL}`).catch(reject);
      });
    } finally {
      client.removeAllListeners("notification");
      await client.query(`UNLISTEN ${TRANSACTIONS_CHANNEL}`).catch(() => {});
      client.release();
    }
    return events;
  }
}
