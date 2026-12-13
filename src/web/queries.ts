import type { Pool } from "../db/pool.js";
import { transactionFilter, type SearchFilters } from "../mcp/tools.js";

export const RANGES = { "7d": 7, "30d": 30, "90d": 90, "12m": 12 } as const;
export type RangeKey = keyof typeof RANGES;

export interface Period {
  /** Inclusive start, UK calendar date (YYYY-MM-DD). */
  start: string;
  /** Exclusive end. */
  end: string;
  prevStart: string;
  granularity: "day" | "month";
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const addMonths = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return iso(d);
};

/** The period a range covers, ending today (UK date), plus the equally long period before it. */
export function periodFor(range: RangeKey, today: string): Period {
  const end = addDays(today, 1);
  if (range === "12m") {
    const start = addMonths(`${today.slice(0, 7)}-01`, -11);
    return { start, end, prevStart: addMonths(start, -12), granularity: "month" };
  }
  const days = RANGES[range];
  const start = addDays(end, -days);
  return { start, end, prevStart: addDays(start, -days), granularity: "day" };
}

const LIST_COLUMNS = `t.id, t.account_id, t.account_name, t.created, t.local_date::text AS local_date, t.status, t.amount,
  t.amount_major, t.currency, t.direction, t.counterparty_name, t.category, t.notes, t.description, t.merchant_emoji,
  m.logo AS merchant_logo, t.merchant_city, t.local_amount, t.local_currency, t.decline_reason, t.pot_name,
  t.is_pot_transfer, t.is_internal_transfer, t.is_spend`;

/** `($n IS NULL OR <col> = $n)`: an optional account filter. */
const forAccount = (n: number, col = "account_id") => `($${n}::text IS NULL OR ${col} = $${n}::text)`;

/** Fixed queries behind the web dashboard. */
export class DashboardQueries {
  constructor(private readonly pool: Pool) {}

  async today(): Promise<string> {
    const { rows } = await this.pool.query("SELECT (now() AT TIME ZONE 'Europe/London')::date::text AS today");
    return rows[0].today;
  }

  /** Open accounts with readable names, personal first. */
  async accounts() {
    const { rows } = await this.pool.query(`
      SELECT an.id, an.type, an.name, an.owners, an.currency,
             (SELECT count(*)::int FROM transactions t WHERE t.account_id = an.id) AS transactions
      FROM account_names an JOIN accounts a USING (id)
      WHERE NOT an.closed
      ORDER BY CASE an.type WHEN 'uk_retail' THEN 0 WHEN 'uk_retail_joint' THEN 1 ELSE 2 END, a.created`);
    return rows;
  }

  /** Dashboard data for one account, or for all accounts combined (accountId undefined). */
  async dashboard(range: RangeKey, accountId?: string) {
    const p = periodFor(range, await this.today());
    const acc = accountId ?? null;
    const q = <T = any>(sql: string, values: unknown[] = []) => this.pool.query(sql, values).then((r) => r.rows as T[]);
    const inPeriod = "local_date >= $1::date AND local_date < $2::date";

    const [balances, pots, totals, previous, series, categories, merchants, recent, sync] = await Promise.all([
      q(`SELECT b.account_id, an.name, an.owners, b.balance, b.total_balance, b.spend_today, b.currency, b.taken_at
         FROM latest_balances b LEFT JOIN account_names an ON an.id = b.account_id
         WHERE ${forAccount(1, "b.account_id")} AND NOT coalesce(an.closed, false)
         ORDER BY CASE an.type WHEN 'uk_retail' THEN 0 WHEN 'uk_retail_joint' THEN 1 ELSE 2 END`, [acc]),
      q(`SELECT p.id, p.name, p.balance, p.goal_amount, p.currency, p.account_id, an.name AS account_name
         FROM pots p LEFT JOIN account_names an ON an.id = p.account_id
         WHERE NOT p.deleted AND ${forAccount(1, "p.account_id")} ORDER BY p.balance DESC`, [acc]),
      q(`SELECT coalesce(-sum(amount) FILTER (WHERE is_spend), 0) AS spent,
                count(*) FILTER (WHERE is_spend)::int AS spend_count,
                coalesce(sum(amount) FILTER (WHERE amount > 0 AND status <> 'declined' AND NOT is_pot_transfer AND NOT is_internal_transfer), 0) AS income,
                count(*) FILTER (WHERE status = 'pending')::int AS pending
         FROM transactions_enriched WHERE ${inPeriod} AND ${forAccount(3)}`, [p.start, p.end, acc]),
      q(`SELECT coalesce(-sum(amount), 0) AS spent FROM transactions_enriched
         WHERE is_spend AND local_date >= $1::date AND local_date < $2::date AND ${forAccount(3)}`, [p.prevStart, p.start, acc]),
      q(`WITH buckets AS (
           SELECT generate_series($1::date, $2::date - 1, ('1 ' || $3)::interval)::date AS bucket)
         SELECT b.bucket::text AS date, coalesce(-sum(t.amount), 0) AS spent, count(t.id)::int AS transactions
         FROM buckets b
         LEFT JOIN transactions_enriched t ON t.is_spend AND date_trunc($3, t.local_date)::date = b.bucket AND ${forAccount(4, "t.account_id")}
         GROUP BY b.bucket ORDER BY b.bucket`, [p.start, p.end, p.granularity, acc]),
      q(`SELECT category, -sum(amount) AS spent, count(*)::int AS transactions
         FROM transactions_enriched WHERE is_spend AND ${inPeriod} AND ${forAccount(3)}
         GROUP BY category ORDER BY spent DESC`, [p.start, p.end, acc]),
      q(`SELECT counterparty_name AS name, max(merchant_emoji) AS emoji, -sum(amount) AS spent, count(*)::int AS transactions
         FROM transactions_enriched WHERE is_spend AND ${inPeriod} AND ${forAccount(3)}
         GROUP BY counterparty_name ORDER BY spent DESC LIMIT 8`, [p.start, p.end, acc]),
      q(`SELECT ${LIST_COLUMNS} FROM transactions_enriched t LEFT JOIN merchants m ON m.id = t.merchant_id
         WHERE ${forAccount(1, "t.account_id")} ORDER BY t.created DESC LIMIT 8`, [acc]),
      q(`SELECT max(last_sync_at) AS last_sync_at FROM sync_state WHERE ${forAccount(1)}`, [acc]),
    ]);

    // Combined balance across accounts (only when they share a currency).
    const currencies = new Set(balances.map((b) => b.currency));
    const sum = (k: string) => balances.reduce((a, b) => a + Number(b[k]), 0);
    const balance = balances.length === 0 || currencies.size > 1
      ? (balances[0] ?? null)
      : { balance: sum("balance"), total_balance: sum("total_balance"), spend_today: sum("spend_today"), currency: balances[0].currency };

    return {
      range,
      account_id: acc,
      period: p,
      balance,
      balances,
      pots,
      totals: { ...totals[0], previous_spent: previous[0]?.spent ?? 0 },
      series,
      categories,
      merchants,
      recent,
      last_sync_at: sync[0]?.last_sync_at ?? null,
    };
  }

  async transactions(f: SearchFilters) {
    const { where, values } = transactionFilter(f);
    const limit = Math.min(Math.max(1, f.limit ?? 50), 200);
    values.push(limit + 1, Math.max(0, f.offset ?? 0));
    const { rows } = await this.pool.query(
      `SELECT ${LIST_COLUMNS} FROM (SELECT * FROM transactions_enriched ${where}) t
       LEFT JOIN merchants m ON m.id = t.merchant_id
       ORDER BY t.created DESC, t.id LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return { rows: rows.slice(0, limit), has_more: rows.length > limit };
  }

  async transaction(id: string) {
    const { rows } = await this.pool.query(
      `SELECT ${LIST_COLUMNS}, t.settled, t.merchant_name, t.merchant_postcode, t.merchant_online, t.metadata, t.account_description,
              m.address AS merchant_address, tx.first_seen_at, tx.changed_at, tx.source, tx.raw
       FROM transactions_enriched t
       JOIN transactions tx ON tx.id = t.id
       LEFT JOIN merchants m ON m.id = t.merchant_id
       WHERE t.id = $1`,
      [id],
    );
    return rows[0] ?? null;
  }

  async categories(): Promise<string[]> {
    const { rows } = await this.pool.query("SELECT DISTINCT category FROM transactions WHERE category <> '' ORDER BY 1");
    return rows.map((r) => r.category);
  }

  async syncState() {
    const { rows } = await this.pool.query(`
      SELECT s.account_id, an.name, an.owners, s.last_sync_at, s.last_sync_count, s.last_error, s.last_error_at,
             (SELECT count(*)::int FROM transactions t WHERE t.account_id = s.account_id) AS transactions,
             (SELECT min(created) FROM transactions t WHERE t.account_id = s.account_id) AS earliest
      FROM sync_state s LEFT JOIN account_names an ON an.id = s.account_id
      ORDER BY CASE an.type WHEN 'uk_retail' THEN 0 WHEN 'uk_retail_joint' THEN 1 ELSE 2 END, s.account_id`);
    return rows;
  }
}
