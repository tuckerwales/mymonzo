import type { Pool } from "./pool.js";

/** Postgres NOTIFY channel that fires whenever a transaction row is inserted or changes. */
export const TRANSACTIONS_CHANNEL = "monzo_transactions";

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

/**
 * Schema migrations, applied in order and recorded in schema_migrations. Never edit a migration
 * that has shipped: add a new one. Column comments matter: agents read them to understand the data.
 */
export const migrations: Migration[] = [
  {
    id: 1,
    name: "initial schema",
    sql: `
CREATE TABLE accounts (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  description text NOT NULL DEFAULT '',
  currency    text NOT NULL,
  closed      boolean NOT NULL DEFAULT false,
  created     timestamptz,
  raw         jsonb NOT NULL,
  synced_at   timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE accounts IS 'Monzo accounts (current accounts, joint accounts).';

CREATE TABLE merchants (
  id        text PRIMARY KEY,
  group_id  text,
  name      text NOT NULL,
  category  text,
  logo      text,
  emoji     text,
  online    boolean,
  atm       boolean,
  address   jsonb,
  raw       jsonb NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE merchants IS 'Merchants seen on card transactions. group_id groups branches of the same business.';

CREATE TABLE pots (
  id          text PRIMARY KEY,
  account_id  text NOT NULL,
  name        text NOT NULL,
  style       text,
  balance     bigint NOT NULL,
  currency    text NOT NULL,
  goal_amount bigint,
  deleted     boolean NOT NULL DEFAULT false,
  created     timestamptz,
  updated     timestamptz,
  raw         jsonb NOT NULL,
  synced_at   timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE pots IS 'Savings pots. balance and goal_amount are in minor units (pence). Refreshed on every sync.';

CREATE TABLE transactions (
  id                text PRIMARY KEY,
  account_id        text NOT NULL,
  created           timestamptz NOT NULL,
  settled           timestamptz,
  updated           timestamptz,
  amount            bigint NOT NULL,
  currency          text NOT NULL,
  local_amount      bigint,
  local_currency    text,
  description       text NOT NULL DEFAULT '',
  counterparty_name text NOT NULL DEFAULT '',
  merchant_id       text,
  category          text NOT NULL DEFAULT '',
  notes             text NOT NULL DEFAULT '',
  is_load           boolean NOT NULL DEFAULT false,
  decline_reason    text,
  scheme            text,
  pot_id            text,
  metadata          jsonb NOT NULL DEFAULT '{}',
  counterparty      jsonb,
  raw               jsonb NOT NULL,
  source            text NOT NULL,
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  changed_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transactions_account_created_idx ON transactions (account_id, created DESC);
CREATE INDEX transactions_created_idx ON transactions (created DESC);
CREATE INDEX transactions_merchant_idx ON transactions (merchant_id);
CREATE INDEX transactions_category_idx ON transactions (category);

COMMENT ON TABLE transactions IS 'Every Monzo transaction, kept up to date in real time from webhooks plus a periodic re-sync. Prefer the transactions_enriched view for analysis.';
COMMENT ON COLUMN transactions.amount IS 'Minor units (pence for GBP). Negative = money out of the account, positive = money in.';
COMMENT ON COLUMN transactions.created IS 'When the transaction happened.';
COMMENT ON COLUMN transactions.settled IS 'When the transaction settled. NULL while pending (and for declined transactions).';
COMMENT ON COLUMN transactions.local_amount IS 'Amount in the currency the payment was made in (minor units), e.g. when abroad.';
COMMENT ON COLUMN transactions.counterparty_name IS 'Best human readable name for who the money went to or came from (merchant, payee or description).';
COMMENT ON COLUMN transactions.category IS 'Monzo category, e.g. groceries, eating_out, transport, bills, entertainment, shopping, general, transfers, savings.';
COMMENT ON COLUMN transactions.notes IS 'Notes the user added in the Monzo app.';
COMMENT ON COLUMN transactions.is_load IS 'True for top-ups (money loaded into the account).';
COMMENT ON COLUMN transactions.decline_reason IS 'Set when the payment was declined, e.g. INSUFFICIENT_FUNDS. Declined transactions moved no money.';
COMMENT ON COLUMN transactions.pot_id IS 'Set when this is a transfer to or from a savings pot.';
COMMENT ON COLUMN transactions.raw IS 'The full transaction object from the Monzo API.';
COMMENT ON COLUMN transactions.source IS 'How the latest version arrived: webhook (real time) or sync (polling/backfill).';
COMMENT ON COLUMN transactions.first_seen_at IS 'When this database first saw the transaction.';
COMMENT ON COLUMN transactions.changed_at IS 'When the stored row last changed (e.g. settled, notes edited).';

CREATE TABLE balance_snapshots (
  id            bigserial PRIMARY KEY,
  account_id    text NOT NULL,
  balance       bigint NOT NULL,
  total_balance bigint NOT NULL,
  spend_today   bigint NOT NULL,
  currency      text NOT NULL,
  taken_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX balance_snapshots_account_taken_idx ON balance_snapshots (account_id, taken_at DESC);
COMMENT ON TABLE balance_snapshots IS 'Account balance over time, recorded after each new transaction and each sync. Minor units (pence). total_balance includes pots.';

CREATE TABLE sync_state (
  account_id   text PRIMARY KEY,
  last_sync_at timestamptz,
  last_sync_since timestamptz,
  last_sync_count integer,
  last_error   text,
  last_error_at timestamptz
);
COMMENT ON TABLE sync_state IS 'Bookkeeping for the API sync job.';

CREATE FUNCTION notify_transaction_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('${TRANSACTIONS_CHANNEL}', json_build_object(
    'op', lower(TG_OP),
    'id', NEW.id,
    'account_id', NEW.account_id,
    'created', NEW.created,
    'amount', NEW.amount,
    'currency', NEW.currency,
    'counterparty', NEW.counterparty_name,
    'category', NEW.category,
    'status', CASE WHEN NEW.decline_reason IS NOT NULL THEN 'declined'
                   WHEN NEW.settled IS NULL THEN 'pending' ELSE 'settled' END,
    'source', NEW.source
  )::text);
  RETURN NEW;
END $$;

CREATE TRIGGER transactions_notify
  AFTER INSERT OR UPDATE ON transactions
  FOR EACH ROW EXECUTE FUNCTION notify_transaction_change();

CREATE VIEW transactions_enriched AS
SELECT
  t.id,
  t.account_id,
  a.description AS account_description,
  t.created,
  (t.created AT TIME ZONE 'Europe/London')::date AS local_date,
  t.settled,
  CASE WHEN t.decline_reason IS NOT NULL THEN 'declined'
       WHEN t.settled IS NULL THEN 'pending'
       ELSE 'settled' END AS status,
  t.amount,
  round(t.amount / 100.0, 2) AS amount_major,
  t.currency,
  CASE WHEN t.amount < 0 THEN 'out' ELSE 'in' END AS direction,
  t.counterparty_name,
  t.description,
  t.category,
  t.notes,
  t.merchant_id,
  m.name AS merchant_name,
  m.group_id AS merchant_group_id,
  m.emoji AS merchant_emoji,
  m.online AS merchant_online,
  m.address->>'city' AS merchant_city,
  m.address->>'postcode' AS merchant_postcode,
  t.local_amount,
  t.local_currency,
  t.decline_reason,
  t.scheme,
  t.pot_id,
  p.name AS pot_name,
  (t.pot_id IS NOT NULL OR coalesce(t.scheme, '') = 'uk_retail_pot') AS is_pot_transfer,
  (t.amount < 0 AND t.decline_reason IS NULL AND t.pot_id IS NULL AND coalesce(t.scheme, '') <> 'uk_retail_pot') AS is_spend,
  t.is_load,
  t.metadata
FROM transactions t
LEFT JOIN merchants m ON m.id = t.merchant_id
LEFT JOIN accounts a ON a.id = t.account_id
LEFT JOIN pots p ON p.id = t.pot_id;

COMMENT ON VIEW transactions_enriched IS 'Transactions joined with merchant, account and pot details. Start here. amount is pence (negative = out); amount_major is pounds. is_spend excludes declines and pot transfers. local_date is the UK calendar date.';

CREATE VIEW daily_spending AS
SELECT account_id, local_date, currency,
       round(-sum(amount) / 100.0, 2) AS spent_major,
       count(*) AS transaction_count
FROM transactions_enriched
WHERE is_spend
GROUP BY account_id, local_date, currency;
COMMENT ON VIEW daily_spending IS 'Total spending per UK calendar day, in pounds (positive numbers). Excludes declines, pot transfers and incoming money.';

CREATE VIEW monthly_category_spending AS
SELECT account_id, date_trunc('month', local_date)::date AS month, category, currency,
       round(-sum(amount) / 100.0, 2) AS spent_major,
       count(*) AS transaction_count
FROM transactions_enriched
WHERE is_spend
GROUP BY account_id, 2, category, currency;
COMMENT ON VIEW monthly_category_spending IS 'Spending per calendar month and category, in pounds (positive numbers).';

CREATE VIEW latest_balances AS
SELECT DISTINCT ON (account_id) account_id, balance, total_balance, spend_today, currency,
       round(balance / 100.0, 2) AS balance_major,
       round(total_balance / 100.0, 2) AS total_balance_major,
       taken_at
FROM balance_snapshots
ORDER BY account_id, taken_at DESC;
COMMENT ON VIEW latest_balances IS 'Most recent known balance per account.';
`,
  },
  {
    id: 2,
    name: "spreadsheet import",
    sql: `
-- Bulk imports of history should not wake every live listener once per row.
CREATE OR REPLACE FUNCTION notify_transaction_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source = 'import' THEN
    RETURN NEW;
  END IF;
  PERFORM pg_notify('${TRANSACTIONS_CHANNEL}', json_build_object(
    'op', lower(TG_OP),
    'id', NEW.id,
    'account_id', NEW.account_id,
    'created', NEW.created,
    'amount', NEW.amount,
    'currency', NEW.currency,
    'counterparty', NEW.counterparty_name,
    'category', NEW.category,
    'status', CASE WHEN NEW.decline_reason IS NOT NULL THEN 'declined'
                   WHEN NEW.settled IS NULL THEN 'pending' ELSE 'settled' END,
    'source', NEW.source
  )::text);
  RETURN NEW;
END $$;

COMMENT ON COLUMN transactions.source IS 'How the latest version arrived: webhook (real time), sync (API polling/backfill) or import (Monzo CSV export / Google Sheet). API data replaces imported rows.';

-- Imported rows have no merchant record: fall back to the export's emoji and pot name.
CREATE OR REPLACE VIEW transactions_enriched AS
SELECT
  t.id,
  t.account_id,
  a.description AS account_description,
  t.created,
  (t.created AT TIME ZONE 'Europe/London')::date AS local_date,
  t.settled,
  CASE WHEN t.decline_reason IS NOT NULL THEN 'declined'
       WHEN t.settled IS NULL THEN 'pending'
       ELSE 'settled' END AS status,
  t.amount,
  round(t.amount / 100.0, 2) AS amount_major,
  t.currency,
  CASE WHEN t.amount < 0 THEN 'out' ELSE 'in' END AS direction,
  t.counterparty_name,
  t.description,
  t.category,
  t.notes,
  t.merchant_id,
  m.name AS merchant_name,
  m.group_id AS merchant_group_id,
  coalesce(m.emoji, nullif(t.raw->'row'->>'Emoji', '')) AS merchant_emoji,
  m.online AS merchant_online,
  m.address->>'city' AS merchant_city,
  m.address->>'postcode' AS merchant_postcode,
  t.local_amount,
  t.local_currency,
  t.decline_reason,
  t.scheme,
  t.pot_id,
  coalesce(p.name, nullif(t.raw->'row'->>'Pot name', '')) AS pot_name,
  (t.pot_id IS NOT NULL OR coalesce(t.scheme, '') = 'uk_retail_pot') AS is_pot_transfer,
  (t.amount < 0 AND t.decline_reason IS NULL AND t.pot_id IS NULL AND coalesce(t.scheme, '') <> 'uk_retail_pot') AS is_spend,
  t.is_load,
  t.metadata
FROM transactions t
LEFT JOIN merchants m ON m.id = t.merchant_id
LEFT JOIN accounts a ON a.id = t.account_id
LEFT JOIN pots p ON p.id = t.pot_id;
`,
  },
  {
    id: 3,
    name: "joint accounts",
    sql: `
CREATE VIEW account_names AS
SELECT a.id, a.type, a.closed, a.currency,
  CASE a.type WHEN 'uk_retail' THEN 'Personal'
              WHEN 'uk_retail_joint' THEN 'Joint'
              WHEN 'uk_business' THEN 'Business'
              ELSE initcap(replace(replace(a.type, 'uk_', ''), '_', ' ')) END AS name,
  (SELECT string_agg(coalesce(nullif(o->>'preferred_first_name', ''), o->>'preferred_name'), ' & ' ORDER BY n)
     FROM jsonb_array_elements(coalesce(a.raw->'owners', '[]'::jsonb)) WITH ORDINALITY AS e(o, n)) AS owners
FROM accounts a;
COMMENT ON VIEW account_names IS 'Readable account names: Personal, Joint (with owners'' first names), Business.';

CREATE INDEX transactions_amount_created_idx ON transactions (amount, created);

-- Money moved between your own accounts (e.g. personal to joint) appears twice, once in each
-- account. It is neither spending nor income, so is_spend leaves it out. Detected from the
-- counterparty's account (id, or sort code and account number), or else from a matching opposite
-- transaction in another of your accounts within 10 minutes.
CREATE OR REPLACE VIEW transactions_enriched AS
SELECT
  t.id,
  t.account_id,
  a.description AS account_description,
  t.created,
  (t.created AT TIME ZONE 'Europe/London')::date AS local_date,
  t.settled,
  CASE WHEN t.decline_reason IS NOT NULL THEN 'declined'
       WHEN t.settled IS NULL THEN 'pending'
       ELSE 'settled' END AS status,
  t.amount,
  round(t.amount / 100.0, 2) AS amount_major,
  t.currency,
  CASE WHEN t.amount < 0 THEN 'out' ELSE 'in' END AS direction,
  t.counterparty_name,
  t.description,
  t.category,
  t.notes,
  t.merchant_id,
  m.name AS merchant_name,
  m.group_id AS merchant_group_id,
  coalesce(m.emoji, nullif(t.raw->'row'->>'Emoji', '')) AS merchant_emoji,
  m.online AS merchant_online,
  m.address->>'city' AS merchant_city,
  m.address->>'postcode' AS merchant_postcode,
  t.local_amount,
  t.local_currency,
  t.decline_reason,
  t.scheme,
  t.pot_id,
  coalesce(p.name, nullif(t.raw->'row'->>'Pot name', '')) AS pot_name,
  (t.pot_id IS NOT NULL OR coalesce(t.scheme, '') = 'uk_retail_pot') AS is_pot_transfer,
  (t.amount < 0 AND t.decline_reason IS NULL AND t.pot_id IS NULL AND coalesce(t.scheme, '') <> 'uk_retail_pot'
    AND NOT x.internal) AS is_spend,
  t.is_load,
  t.metadata,
  an.name AS account_name,
  x.internal AS is_internal_transfer
FROM transactions t
LEFT JOIN merchants m ON m.id = t.merchant_id
LEFT JOIN accounts a ON a.id = t.account_id
LEFT JOIN account_names an ON an.id = t.account_id
LEFT JOIN pots p ON p.id = t.pot_id
CROSS JOIN LATERAL (SELECT (
  t.decline_reason IS NULL AND t.merchant_id IS NULL AND t.pot_id IS NULL
  AND coalesce(t.scheme, '') <> 'uk_retail_pot'
  AND coalesce(t.raw->'row'->>'Type', '') <> 'Card payment'
  AND (
    EXISTS (
      SELECT 1 FROM accounts oa
      WHERE oa.id <> t.account_id
        AND (oa.id = t.counterparty->>'account_id'
          OR (coalesce(oa.raw->>'account_number', '') <> ''
              AND oa.raw->>'account_number' = t.counterparty->>'account_number'
              AND replace(oa.raw->>'sort_code', '-', '') = replace(t.counterparty->>'sort_code', '-', ''))))
    -- No usable details: pair it with an opposite transaction in another of our accounts, unless
    -- that one is known to involve someone else (e.g. a partner paying in the same amount).
    OR (coalesce(t.counterparty->>'account_number', '') = '' AND coalesce(t.counterparty->>'account_id', '') = ''
      AND EXISTS (
        SELECT 1 FROM transactions o
        WHERE o.amount = -t.amount
          AND o.created BETWEEN t.created - interval '10 minutes' AND t.created + interval '10 minutes'
          AND o.account_id <> t.account_id
          AND o.merchant_id IS NULL AND o.decline_reason IS NULL AND o.pot_id IS NULL
          AND coalesce(o.scheme, '') <> 'uk_retail_pot'
          AND coalesce(o.raw->'row'->>'Type', '') <> 'Card payment'
          AND ((coalesce(o.counterparty->>'account_number', '') = '' AND coalesce(o.counterparty->>'account_id', '') = '')
            OR EXISTS (
              SELECT 1 FROM accounts oa2
              WHERE oa2.id = t.account_id
                AND (oa2.id = o.counterparty->>'account_id'
                  OR (coalesce(oa2.raw->>'account_number', '') <> ''
                      AND oa2.raw->>'account_number' = o.counterparty->>'account_number'
                      AND replace(oa2.raw->>'sort_code', '-', '') = replace(o.counterparty->>'sort_code', '-', '')))))))
  )) AS internal) x;

COMMENT ON VIEW transactions_enriched IS 'Transactions joined with merchant, account and pot details. Start here. amount is pence (negative = out); amount_major is pounds. account_name is Personal / Joint. is_spend excludes declines, pot transfers and transfers between your own accounts (is_internal_transfer). local_date is the UK calendar date.';
`,
  },
];

/** Apply any migrations that have not run yet. Safe to call concurrently from several processes. */
export async function migrate(pool: Pool): Promise<number[]> {
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('mymonzo_migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query<{ id: number }>("SELECT id FROM schema_migrations");
    const done = new Set(rows.map((r) => r.id));
    for (const m of migrations) {
      if (done.has(m.id)) continue;
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO schema_migrations (id, name) VALUES ($1, $2)", [m.id, m.name]);
        await client.query("COMMIT");
        applied.push(m.id);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${m.id} (${m.name}) failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('mymonzo_migrations'))").catch(() => {});
    client.release();
  }
  return applied;
}
