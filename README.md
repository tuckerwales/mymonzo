# mymonzo

A personal integration with the [Monzo developer API](https://docs.monzo.com). It:

- logs in with OAuth and keeps the access token fresh (refresh tokens are rotated and persisted),
- subscribes to **transaction webhooks** and runs your own handlers on every `transaction.created` event,
- creates **feed items** in the Monzo app (from handlers or the CLI),
- keeps a **real-time Postgres database** of your transactions, pots and balances,
- exposes that database to **agents** over MCP (Claude Code, Claude Desktop, or any MCP client),
- has a **web dashboard** (balance, spending charts, searchable transactions that update live) and
  **deploys to a server** with Docker and automatic HTTPS,
- covers the rest of the personal API: accounts, balance, transactions, metadata annotations, pots, attachments and receipts.

TypeScript on Node 22+. Runtime dependencies are only `pg` and the MCP SDK; the Monzo side uses built-in `fetch` and `node:http`.

## Deploying to a server

`deploy/` holds a Docker Compose stack: the app, Postgres, and [Caddy](https://caddyserver.com) for automatic
HTTPS. Any small VPS with Docker works.

1. Point a domain (e.g. `money.example.com`) at the server with a DNS A/AAAA record, and open ports 80 and 443.
2. At <https://developers.monzo.com>, create a **Confidential** OAuth client with Redirect URL
   `https://money.example.com/oauth/callback`.
3. On the server:
   ```sh
   git clone <this repo> && cd mymonzo
   cp deploy/.env.example deploy/.env    # fill in DOMAIN, Monzo client, WEB_PASSWORD and the secrets
   docker compose -f deploy/docker-compose.yml up -d --build
   ```
4. Open `https://money.example.com`, log in with `WEB_PASSWORD`, and go to **Settings**:
   1. **Connect Monzo**, click the magic link Monzo emails you, then approve access in the Monzo app and press **Check again**.
   2. Press **Import full history** within 5 minutes if you want more than 90 days (Monzo's rule), or just **Sync now**.
   3. Press **Register webhook**. From then on transactions appear the moment they happen.

Tokens live in the `appdata` volume and the database in `pgdata`. CLI commands run inside the container, e.g.
`docker compose -f deploy/docker-compose.yml exec app node dist/cli.js db status`.
To update: `git pull && docker compose -f deploy/docker-compose.yml up -d --build`.

### Web interface

- **Overview**: balance, spending and money in for the last 7 / 30 / 90 days or 12 months (compared with the period
  before), spending per day or month, spending by category and merchant, pots, and recent activity.
- **Transactions**: search and filter by text, category, direction, status and date, grouped by day. Click one for
  its details and the raw API data.
- **Settings**: Monzo connection, webhook, sync status, and agent access.
- **Live**: new transactions pop up and the page refreshes itself (server-sent events from Postgres `NOTIFY`).

Security: one password (`WEB_PASSWORD`), HTTP-only signed session cookies (30 days), 10 wrong guesses per 15 minutes
per address, cross-site requests refused, and a strict Content Security Policy. Changing `WEB_PASSWORD` logs
everyone out. The webhook endpoint stays protected by its secret path and API verification.

### Agents on a deployed server

With `AGENT_API_TOKEN` set, the same read-only MCP tools are served over HTTP at `https://<domain>/mcp`:

```sh
claude mcp add --transport http mymonzo https://money.example.com/mcp \
  --header "Authorization: Bearer <AGENT_API_TOKEN>"
```

## Local setup

1. Create a client at <https://developers.monzo.com> (Clients > New OAuth Client):
   - **Redirect URL**: `http://localhost:8765/oauth/callback`
   - **Confidentiality**: Confidential (so you get refresh tokens)
2. Install and configure:
   ```sh
   npm install
   cp .env.example .env
   npm run cli -- secret          # paste the output into WEBHOOK_SECRET
   ```
   Fill in `MONZO_CLIENT_ID` and `MONZO_CLIENT_SECRET`.
3. Log in:
   ```sh
   npm run cli -- login
   ```
   Open the printed URL, click the magic link Monzo emails you, then **approve access in the Monzo app**
   (Strong Customer Authentication). Until you approve, API calls fail with `forbidden.insufficient_permissions`.
   Tokens are stored in `.data/tokens.json` (mode 600).
4. Check it worked:
   ```sh
   npm run cli -- whoami
   npm run cli -- balance
   ```

## Receiving transaction webhooks

Monzo needs a public HTTPS URL. For local development use a tunnel, for example
`cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`, and put its URL in `PUBLIC_BASE_URL`.

```sh
npm run serve -- --register      # registers the webhook (idempotently) and starts the receiver
```

The receiver listens on `POST /webhooks/monzo/<WEBHOOK_SECRET>` (plus `GET /healthz`). Monzo does not sign
webhook requests, so two things protect you:

- the secret in the path (unknown paths get a 404), and
- **verification**: each `transaction.created` event is re-fetched from the API with `expand[]=merchant`
  before handlers see it, so forged payloads are dropped and handlers always get canonical data.

Every delivery is acknowledged with 200 immediately and processed in the background, so slow handlers never
trigger Monzo retries. Redeliveries are deduplicated by transaction id, and a failing handler does not stop the others.

Manage registrations with `npm run cli -- webhooks list|register|sync|delete <id>|delete-all`.

### Built-in handlers

See `src/handlers/builtin.ts`:

| Handler          | What it does |
| ---------------- | ------------ |
| `log-transaction` | Logs every transaction as a JSON line |
| `spend-alert`     | Feed item for any single spend at or above `SPEND_ALERT_THRESHOLD_PENCE` (default £50), ignoring pot transfers and declines |
| `declined-alert`  | Feed item explaining why a payment was declined |

### Writing your own

A transaction handler is an object with a `name` and a `handle(tx, ctx)` function. `ctx.monzo` is the
authenticated API client:

```ts
import type { TransactionHandler } from "./handlers/types.js";
import { isSpend } from "./monzo/transactions.js";

// Round every card spend up to the next pound into a pot.
export const roundUp: TransactionHandler = {
  name: "round-up",
  async handle(tx, { monzo }) {
    if (!isSpend(tx)) return;
    const pennies = (100 - (-tx.amount % 100)) % 100;
    if (pennies > 0) await monzo.depositIntoPot("pot_xxx", tx.account_id, pennies, `roundup-${tx.id}`);
  },
};
```

Add it to `defaultTransactionHandlers` in `src/handlers/builtin.ts`, or pass `transactionHandlers` to
`createApp()`. For other event types, register an `EventHandler` with `type: "some.event"` or `"*"`.

## Transactions database

Every transaction is stored in Postgres the moment Monzo tells us about it, so an agent (or SQL, or a dashboard)
always has an up-to-date copy.

```
Monzo ──webhook──▶ serve ──upsert──▶ Postgres ──NOTIFY monzo_transactions──▶ db watch / agents
      ◀──API sync every 15 min──┘                │
                                                 └──▶ MCP server (read-only) ──▶ Claude / your agent
```

- **Webhooks** insert new transactions instantly (after the usual API verification).
- **A periodic sync** (every `SYNC_INTERVAL_MINUTES`, default 15) re-reads the last `SYNC_RECONCILE_DAYS` (default 14)
  days. Monzo sends no webhook when a payment settles or you edit its notes, so this is what keeps those current; it also
  fills any gap while the server was down, and refreshes pots and the balance.
- Rows are only rewritten when Monzo's copy changed, and every insert or real change fires a Postgres
  `NOTIFY` on the `monzo_transactions` channel with a small JSON payload.

### Set up

```sh
docker compose up -d                    # or use any Postgres 14+ (Supabase, Neon, RDS...)
echo 'DATABASE_URL=postgres://mymonzo:mymonzo@localhost:5432/mymonzo' >> .env
npm run cli -- db sync                  # creates the schema and backfills the last 89 days
npm run serve -- --register             # now stays in sync in real time
```

Add `WEB_PASSWORD=...` to `.env` and the dashboard is at <http://localhost:3000>.

Monzo only serves the last 90 days of history once a login is more than 5 minutes old. To import everything,
run `npm run cli -- login` and then `npm run cli -- db sync --full` straight away.

Other commands: `db migrate` (create or upgrade the schema; `serve` and `db sync` do this automatically),
`db status`, and `db watch`, which prints transactions live as they are stored.

### Importing history from Monzo's export

The API only returns the last 90 days (except in the first 5 minutes after logging in). For older history, import
Monzo's CSV export: either the **auto-export Google Sheet** (open it, select the transactions tab, then
File > Download > Comma-separated values) or the CSV you can export from the Monzo app.

- In the web interface: **Settings > Import history**. It shows what the file contains before saving anything.
- From the command line: `npm run cli -- db import ~/Downloads/monzo.csv [--dry-run] [--account acc_...]`

How it merges:

- Rows are matched by Monzo's transaction id, so importing the same or an overlapping file again is safe.
- Data from the API always wins: an import never overwrites a transaction the API has provided, and the next
  sync replaces imported rows with the full API objects (merchant details, settlement time and so on).
- Dates and times in the export are UK local time and are converted to UTC, summer time included. Imported
  transactions count as settled; the export has no settlement time.
- The export doesn't say which account it is for: it goes to `--account`, the only account in the database, or
  your only account from the API. With a joint account as well, say which one with `--account`.
- Pot transfers are linked to pots by name. Imports don't fire live notifications, so a big import doesn't
  flood open dashboards or listening agents.
- Rows that can't be read (a bad date or amount) are listed and skipped; the rest still import.

### Joint accounts

Personal and joint accounts are both picked up automatically: sync, webhooks, the dashboard and the agent tools
cover every open account of the types in `MONZO_ACCOUNT_TYPES` (default `uk_retail,uk_retail_joint`). To choose
exactly, set `MONZO_ACCOUNT_IDS=acc_personal,acc_joint` (`npm run cli -- accounts` lists them; a `*` marks the
ones in use). Monzo asks the other joint account holder nothing, but it may ask you to approve access for the joint
account separately in the app; until then that account shows a sync error and the others carry on.

- The web dashboard has an **All accounts / Personal / Joint** switcher. "All" shows a combined balance with the
  split underneath, and labels each transaction and pot with its account.
- Money moved between your own accounts (topping up the joint account from your personal one) shows up in both
  accounts but is neither spending nor income: `is_internal_transfer` is true and `is_spend` false. It is detected
  from the payee's account details, or failing that from a matching opposite payment in another of your accounts
  within 10 minutes. Your partner paying the same amount in at the same time is not matched, because their payment
  names their own account.
- Webhooks are registered per account; `serve --register` and the Settings page do all of them.
- Monzo's export covers one account, so with several accounts, pick which one it is for (`--account` on the CLI,
  or the drop-down on the Settings page).

### Schema

| Object | What it holds |
| --- | --- |
| `transactions_enriched` (view) | **Start here.** Transactions joined with merchant, account and pot; adds `amount_major` (pounds), `status` (pending / settled / declined), `direction`, `is_spend`, `is_pot_transfer`, `is_internal_transfer`, `account_name` (Personal / Joint), `local_date` (UK date) |
| `transactions` | One row per Monzo transaction; `raw` keeps the full API object |
| `merchants`, `accounts`, `pots` | Reference data, refreshed on every sync |
| `account_names` (view) | Readable account names (Personal, Joint) and the joint account's owners |
| `balance_snapshots`, `latest_balances` (view) | Balance over time, recorded after each transaction and sync |
| `daily_spending`, `monthly_category_spending` (views) | Ready-made spending rollups in pounds |
| `sync_state` | When each account last synced, and the last error |

Amounts in tables are integers in pence, negative for money out. Every table and important column carries a
`COMMENT`, which is what agents read to understand the data.

## Using it from an agent (MCP)

`src/mcp/main.ts` is an MCP server (stdio) over the database. This repo's `.mcp.json` registers it, so
**Claude Code picks it up automatically** when started in this directory. For Claude Desktop or other clients:

```json
{
  "mcpServers": {
    "mymonzo": { "command": "npx", "args": ["tsx", "src/mcp/main.ts"], "cwd": "/path/to/mymonzo" }
  }
}
```

It reads `DATABASE_URL` (or `AGENT_DATABASE_URL`) from `.env`. Tools:

| Tool | Does |
| --- | --- |
| `search_transactions` | Filter by text, category, dates, amount range, direction, status |
| `spending_summary` | Spending grouped by category, merchant, day, week or month |
| `account_overview` | Balances, pots, how much history is stored, sync health |
| `describe_database` | Tables, views, columns and their documentation |
| `run_sql` | Any single read-only SQL statement |
| `wait_for_transactions` | Blocks until new or changed transactions arrive (LISTEN/NOTIFY), then returns them |

Ask things like "how much did I spend on eating out each month this year?", "what are my recurring payments?",
or "wait for my next payment and tell me if it's over £20".

**The agent cannot change anything.** Every tool call runs in a `READ ONLY` transaction with a 15 second statement
timeout, one statement at a time. For defence in depth, give it a role that can only read:

```sql
CREATE ROLE mymonzo_agent LOGIN PASSWORD 'change-me';
GRANT USAGE ON SCHEMA public TO mymonzo_agent;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO mymonzo_agent;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mymonzo_agent;
```

and set `AGENT_DATABASE_URL=postgres://mymonzo_agent:change-me@localhost:5432/mymonzo`.

## Feed items

```sh
npm run cli -- feed --title "Hello from mymonzo" --body "This is a feed item" \
  --image https://example.com/icon.png --url https://example.com --bg "#FCF1EE"
```

From code:

```ts
await monzo.createFeedItem({
  account_id,
  url: "https://example.com",               // opened when tapped (optional)
  params: { title: "Hi", body: "...", image_url: "https://example.com/icon.png" },
});
```

## CLI reference

```
login | logout | whoami
accounts | balance | pots
transactions [--since ISO] [--limit N]
annotate <txId> key=value...
pot-deposit <potId> <amount> | pot-withdraw <potId> <amount>   (amount in pounds)
feed --title T [--body B] [--image URL] [--url URL] [--bg #hex]
webhooks list | register [url] | sync | delete <id> | delete-all
db migrate | sync [--since ISO] [--full] | import <file.csv> [--dry-run] | watch | status
serve [--register]
secret
```

Commands that act on one account (`balance`, `pots`, `transactions`, `pot-*`, `feed`, `db import`) accept
`--account <id>` and default to your personal account; `webhooks` and `db sync` cover every account unless given `--account`, and `serve` always does. Run `npm run cli -- --help` for details.

## Development

```sh
npm test          # vitest, no network: the Monzo API is faked; database tests are skipped
npm run test:db   # also runs the Postgres tests (TEST_DATABASE_URL, default: mymonzo_test on the compose DB;
                  # its public schema is wiped, so point it at a throwaway database)
npm run typecheck
npm run build     # compiles to dist/; then `npm start` runs the server
```

Layout:

```
src/monzo/      API client, OAuth, types, transaction helpers
src/handlers/   webhook dispatcher and built-in handlers
src/server/     webhook HTTP server and verification
src/db/         Postgres schema, migrations, repository and API sync
src/import/     Monzo CSV export / Google Sheet importer
src/mcp/        MCP server exposing the database to agents
src/web/        web interface: auth, dashboard API, live events, MCP over HTTP
web/            the browser app (plain HTML/CSS/JS, no build step)
deploy/         production Docker Compose stack with Caddy
src/store/      token persistence
src/cli.ts      command line entry point
```

## Notes on the Monzo API

- The personal API is for your own account only; it is not for building apps for other people.
- Amounts are integers in minor units (pence); negative means money out.
- After the first 5 minutes of a login, transaction history is limited to the last 90 days.
- Access tokens last about 6 hours. Only confidential clients get refresh tokens, which are single use.
