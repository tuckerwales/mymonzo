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

const LIST_COLUMNS = `t.id, t.created, t.local_date::text AS local_date, t.status, t.amount, t.amount_major, t.currency,
  t.direction, t.counterparty_name, t.category, t.notes, t.description, t.merchant_emoji, m.logo AS merchant_logo,
  t.merchant_city, t.local_amount, t.local_currency, t.decline_reason, t.pot_name, t.is_pot_transfer, t.is_spend`;

/** Fixed queries behind the web dashboard. */
export class DashboardQueries {
  constructor(private readonly pool: Pool) {}

  async today(): Promise<string> {
    const { rows } = await this.pool.query("SELECT (now() AT TIME ZONE 'Europe/London')::date::text AS today");
    return rows[0].today;
  }

  async dashboard(range: RangeKey) {
    const p = periodFor(range, await this.today());
    const q = <T = any>(sql: string, values: unknown[] = []) => this.pool.query(sql, values).then((r) => r.rows as T[]);
    const inPeriod = "local_date >= $1::date AND local_date < $2::date";

    const [balances, pots, totals, previous, series, categories, merchants, recent, sync] = await Promise.all([
      q("SELECT account_id, balance, total_balance, spend_today, currency, taken_at FROM latest_balances ORDER BY taken_at DESC"),
      q("SELECT id, name, balance, goal_amount, currency FROM pots WHERE NOT deleted ORDER BY balance DESC"),
      q(`SELECT coalesce(-sum(amount) FILTER (WHERE is_spend), 0) AS spent,
                count(*) FILTER (WHERE is_spend)::int AS spend_count,
                coalesce(sum(amount) FILTER (WHERE amount > 0 AND status <> 'declined' AND NOT is_pot_transfer), 0) AS income,
                count(*) FILTER (WHERE status = 'pending')::int AS pending
         FROM transactions_enriched WHERE ${inPeriod}`, [p.start, p.end]),
      q(`SELECT coalesce(-sum(amount), 0) AS spent FROM transactions_enriched
         WHERE is_spend AND local_date >= $1::date AND local_date < $2::date`, [p.prevStart, p.start]),
      q(`WITH buckets AS (
           SELECT generate_series($1::date, $2::date - 1, ('1 ' || $3)::interval)::date AS bucket)
         SELECT b.bucket::text AS date, coalesce(-sum(t.amount), 0) AS spent, count(t.id)::int AS transactions
         FROM buckets b
         LEFT JOIN transactions_enriched t ON t.is_spend AND date_trunc($3, t.local_date)::date = b.bucket
         GROUP BY b.bucket ORDER BY b.bucket`, [p.start, p.end, p.granularity]),
      q(`SELECT category, -sum(amount) AS spent, count(*)::int AS transactions
         FROM transactions_enriched WHERE is_spend AND ${inPeriod}
         GROUP BY category ORDER BY spent DESC`, [p.start, p.end]),
      q(`SELECT counterparty_name AS name, max(merchant_emoji) AS emoji, -sum(amount) AS spent, count(*)::int AS transactions
         FROM transactions_enriched WHERE is_spend AND ${inPeriod}
         GROUP BY counterparty_name ORDER BY spent DESC LIMIT 8`, [p.start, p.end]),
      q(`SELECT ${LIST_COLUMNS} FROM transactions_enriched t LEFT JOIN merchants m ON m.id = t.merchant_id
         ORDER BY t.created DESC LIMIT 8`),
      q("SELECT max(last_sync_at) AS last_sync_at FROM sync_state"),
    ]);

    return {
      range,
      period: p,
      balance: balances[0] ?? null,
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
      SELECT s.account_id, s.last_sync_at, s.last_sync_count, s.last_error, s.last_error_at,
             (SELECT count(*)::int FROM transactions t WHERE t.account_id = s.account_id) AS transactions,
             (SELECT min(created) FROM transactions t WHERE t.account_id = s.account_id) AS earliest
      FROM sync_state s ORDER BY s.last_sync_at DESC NULLS LAST`);
    return rows;
  }
}
