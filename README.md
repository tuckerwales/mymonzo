<h1 align="center"><img alt="mymonzo" src="docs/logo.jpg" width="280"></h1>

<p align="center"><a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a></p>

**Your Monzo account in your own Postgres database, in real time.** A self-hosted companion built on the
[Monzo developer API](https://docs.monzo.com): it keeps a live copy of every transaction, gives you a private web
dashboard over it, lets AI agents answer questions about your money (read-only), and runs your own code on every
payment.

<img alt="The mymonzo overview: combined balance, spending per day, spending by category and merchant, recent activity and pots" src="docs/screenshots/overview-light.png">

<p align="center"><sub>Screenshots use made-up data from <a href="#try-the-demo">the demo</a>.</sub></p>

## Features

- **Real-time transactions database**: every transaction, pot and balance stored in Postgres the moment it happens,
  with a documented schema and ready-made views.
- **Web dashboard**: balance, spending charts, and searchable transactions that update live. Works on your phone,
  in light and dark mode.
- **Agent access over MCP**: read-only tools for Claude Code, Claude Desktop or any MCP client. Ask "what did I spend
  on eating out each month this year?" and get an answer from your own data.
- **Transaction webhooks**: run your own handlers on every payment (alerts, round-ups, anything).
- **Feed items**: post cards into the Monzo app from handlers or the CLI.
- **Full history import** from Monzo's CSV export, beyond the API's 90-day limit.
- **Personal and joint accounts**, both picked up automatically, with transfers between them kept out of your spending.
- **One-command deployment** with Docker and automatic HTTPS, then a guided setup in the browser: no API keys in
  config files.

TypeScript on Node.js 22+. Runtime dependencies are only `pg`, `zod` and the MCP SDK; the Monzo side uses
built-in `fetch` and `node:http`.

> [!NOTE]
> Monzo's developer API is for accessing **your own** account. This project is not affiliated with or endorsed by
> Monzo, and it is not a way to build apps for other people.

## Screenshots

**Transactions**, grouped by day, with search and filters (dark mode):

<img alt="Transactions grouped by day, with search and filters" src="docs/screenshots/transactions-dark.png">

**Transaction details**: amount, status, category, notes, location and the raw API data:

<img alt="A transaction's details: amount, status, category, notes, location and the raw API data" src="docs/screenshots/detail-light.png">

**Settings**: Monzo connection, webhooks, sync status, history import and agent access:

<img alt="Settings: Monzo connection, webhooks, sync status, history import and agent access" src="docs/screenshots/settings-light.png">

**On your phone**:

<p align="center"><img alt="The overview on a phone" src="docs/screenshots/mobile-light.png" width="280"></p>

## How it works

```
Monzo ──webhook──▶ mymonzo ──upsert──▶ Postgres ──NOTIFY──▶ live dashboard
      ◀──API sync every 15 min──┘          │
                                           └──▶ MCP server (read-only) ──▶ Claude / your agent
```

Monzo calls the server the moment you pay. The server checks the transaction against the API, stores it, runs your
handlers, and pushes it to any open dashboard. A periodic sync picks up what webhooks don't cover (settlements,
edited notes, anything missed while the server was down).

## Contents

- [Try the demo](#try-the-demo)
- [Requirements](#requirements)
- [Quick start (local)](#quick-start-local)
- [Deploying to a server](#deploying-to-a-server)
- [Configuration](#configuration)
- [Receiving transaction webhooks](#receiving-transaction-webhooks)
- [Transactions database](#transactions-database)
- [Using it from an agent (MCP)](#using-it-from-an-agent-mcp)
- [Feed items](#feed-items)
- [CLI reference](#cli-reference)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Try the demo

See the dashboard without a Monzo account or any setup. The demo fills a separate database with about a year of
made-up transactions for a personal and a joint account, and answers the Monzo API from memory: nothing is sent to
Monzo.

```sh
git clone https://github.com/tuckerwales/mymonzo.git
cd mymonzo
npm install
docker compose up -d     # Postgres on localhost:5432
npm run demo
```

Open <http://localhost:3000> and log in with the password `demo`. The demo uses its own database, `mymonzo_demo`
(created if missing and wiped on each start; set `DEMO_DATABASE_URL` to use another one whose name ends in `_demo`),
so it never touches your real data.

## Requirements

| For | You need |
| --- | --- |
| Everything | A Monzo account, and the Monzo app on your phone (to approve API access) |
| Running locally | [Node.js](https://nodejs.org) 22 or newer, and Git |
| The database and dashboard | Postgres 14 or newer. [Docker](https://docs.docker.com/get-docker/) with Compose v2 gives you one with a single command |
| Live webhooks locally | A tunnel such as [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) or [ngrok](https://ngrok.com) |
| Deploying | A Linux server with Docker, a domain name, and ports 80 and 443 open |

## Quick start (local)

This gets you from nothing to a dashboard of your transactions on <http://localhost:3000> in about ten minutes.
There are no secrets to put in files: the web interface walks you through everything.
To run it on a server instead, skip to [Deploying to a server](#deploying-to-a-server).

### 1. Install and start

```sh
git clone https://github.com/tuckerwales/mymonzo.git
cd mymonzo
npm install
cp .env.example .env        # points DATABASE_URL at the database below; nothing to fill in
docker compose up -d        # Postgres 17 on localhost:5432 (data kept in a Docker volume)
npm run serve
```

On first start the server prints a **setup code**:

```
{"level":"warn","msg":"setup needed: open the web interface and enter this setup code ...","setup_code":"K7QF-M2XP-9HWD"}
```

Any Postgres 14+ works in place of Docker (Supabase, Neon, RDS, a local install): just point `DATABASE_URL` at it.

### 2. Follow the setup steps

Open <http://localhost:3000>. The setup page takes you through:

1. **Claim the server**: enter the setup code and choose a password for the dashboard. The code proves you are
   the person running the server; a new one is printed each time it starts until a password is chosen.
2. **Create a Monzo API client** at <https://developers.monzo.com> (sign in with your Monzo email address and
   approve the sign-in in the Monzo app). The page shows the exact **Redirect URL** to paste (here
   `http://localhost:3000/oauth/callback`) and reminds you to choose **Confidential** (only confidential clients
   get refresh tokens; otherwise you must log in again every ~6 hours). Paste the **Client ID**
   (`oauth2client_...`) and **Client secret** (`mnzconf....`) back into the page.
3. **Connect Monzo**: enter your email address at Monzo and click the magic link it emails you.
4. **Approve access in the Monzo app** (Strong Customer Authentication), then press **Check again**. Until you
   do, every API call fails with `forbidden.insufficient_permissions`.
5. **Import full history**. Monzo only returns more than 90 days of history in the first 5 minutes after you
   connect, so the page offers it straight away. You can also
   [import Monzo's CSV export](#importing-history-from-monzos-export) at any time.
6. **Real-time updates** (optional): needs a public HTTPS address; see [webhooks](#receiving-transaction-webhooks).
   Without them the server re-syncs every 15 minutes, so new transactions still appear on their own.

What you enter is saved in `.data/settings.json` (readable only by you, next to the Monzo tokens in
`.data/tokens.json`). You can change the Monzo client, the password and agent access later under **Settings**.

Next steps:

- Ask Claude about your spending: `.mcp.json` registers the [MCP server](#using-it-from-an-agent-mcp), so
  Claude Code started in this directory picks it up automatically.
- [Write your own transaction handler](#writing-your-own).
- [Deploy it](#deploying-to-a-server) so it runs all the time.

### Using the CLI

The CLI reads the same `.data/` folder, so once you've connected in the browser it just works:

```sh
npm run cli -- whoami
npm run cli -- balance
```

To log in from the terminal instead of the browser (`npm run cli -- login`), also add
`http://localhost:8765/oauth/callback` to your client's Redirect URLs on developers.monzo.com.

## Deploying to a server

`deploy/` holds a production Docker Compose stack: the app, Postgres, and [Caddy](https://caddyserver.com) for
automatic HTTPS (Let's Encrypt). Any small VPS with Docker works, and you don't need Node.js on the server. The
only configuration is your domain and a database password; everything else is done in the browser.

1. **DNS**: point a domain (e.g. `money.example.com`) at the server with an A and/or AAAA record, and open ports
   80 and 443. Caddy needs both to get a certificate.
2. **Configure**, on the server:
   ```sh
   git clone https://github.com/tuckerwales/mymonzo.git
   cd mymonzo
   cp deploy/.env.example deploy/.env
   ```
   In `deploy/.env`, set `DOMAIN` to your domain and `POSTGRES_PASSWORD` to the output of `openssl rand -hex 32`.
3. **Start**, and get the setup code:
   ```sh
   docker compose -f deploy/docker-compose.yml up -d --build
   docker compose -f deploy/docker-compose.yml logs app | grep setup_code
   ```
4. **Set up**: open `https://money.example.com` and follow the [setup steps](#2-follow-the-setup-steps). The
   Redirect URL for your Monzo client is `https://money.example.com/oauth/callback` (the page shows it). Then
   import your full history and register the webhook: from then on transactions appear the moment they happen.

The setup code matters most here: until a password is chosen, anyone who can reach the site could otherwise
claim it. Finish setup soon after starting, and don't share the code.

### Operating it

| Task | Command (from the repository directory) |
| --- | --- |
| Update to the latest version | `git pull && docker compose -f deploy/docker-compose.yml up -d --build` |
| View logs | `docker compose -f deploy/docker-compose.yml logs -f app` |
| Run a CLI command | `docker compose -f deploy/docker-compose.yml exec app node dist/cli.js db status` |
| Back up the database | `docker compose -f deploy/docker-compose.yml exec postgres pg_dump -U mymonzo mymonzo > backup.sql` |
| Stop | `docker compose -f deploy/docker-compose.yml down` (data is kept) |

Tokens and the settings from setup live in the `appdata` volume, and the database in `pgdata`. `down -v` deletes both.

### Web interface

- **Overview**: balance, spending and money in for the last 7 / 30 / 90 days or 12 months (compared with the period
  before), spending per day or month, spending by category and merchant, pots, and recent activity.
- **Transactions**: search and filter by text, category, direction, status and date, grouped by day. Click one for
  its details and the raw API data.
- **Settings**: Monzo connection, webhook, sync status, history import, and agent access.
- **Live**: new transactions pop up and the page refreshes itself (server-sent events from Postgres `NOTIFY`).

Security: one password (chosen during setup and stored as a scrypt hash, or fixed with `WEB_PASSWORD`), HTTP-only
signed session cookies (30 days), 10 wrong guesses per 15 minutes per address (for the setup code too), cross-site
requests refused, and a strict Content Security Policy. Changing the password logs everyone out. The webhook
endpoint stays protected by its secret path and API verification.

### Agents on a deployed server

Under **Settings > Agent access**, give the token a name (e.g. "Claude Code on laptop") and press **Turn on**. The
page shows the token once, and the command to add the read-only MCP tools at `https://<domain>/mcp` to Claude Code:

```sh
claude mcp add --transport http mymonzo https://money.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

To add it to Claude on the web, desktop or mobile, go to **Settings > Connectors > Add custom connector**, use
`https://money.example.com/mcp` as the URL, and add a request header named `x-api-key` with the token as its value.
(Claude keeps the `Authorization` header for its own sign-in, so the endpoint accepts the token in either header.)

Make one token per client with **Add token**, so each can be revoked on its own. The list shows each token's name,
its last four characters, and when it was last used. **Revoke** stops that one client at once; with no tokens left
the endpoint is gone. Only a hash of each token is saved, so `settings.json` can't be used to connect.

## Configuration

You don't need any configuration to start: the [setup steps](#2-follow-the-setup-steps) in the web interface
ask for the Monzo client and a password, and generate the secrets. They are saved in `settings.json` next to the
token file (`.data/` locally, the `appdata` volume in Docker).

Environment variables are still read, and they **win** over what setup saved: a value set there is used as-is,
and the web interface shows it as managed by the server. Locally they are read from `.env` in the working
directory (real environment variables win); the Docker deployment reads `deploy/.env`. Annotated templates:
[`.env.example`](.env.example) and [`deploy/.env.example`](deploy/.env.example).

**Monzo**

| Variable | Default | Description |
| --- | --- | --- |
| `MONZO_CLIENT_ID` | from setup | Client ID from developers.monzo.com |
| `MONZO_CLIENT_SECRET` | from setup | Client secret from developers.monzo.com |
| `MONZO_REDIRECT_URI` | `http://localhost:8765/oauth/callback` | Only for `cli login`: must be on localhost and one of the client's Redirect URLs. The web interface uses `PUBLIC_BASE_URL` (or the address you opened it on) + `/oauth/callback` |
| `MONZO_ACCOUNT_IDS` | all matching accounts | Comma-separated account ids to use; `cli accounts` lists them |
| `MONZO_ACCOUNT_TYPES` | `uk_retail,uk_retail_joint` | Account types used when `MONZO_ACCOUNT_IDS` is unset |
| `TOKEN_FILE` | `.data/tokens.json` | Where OAuth tokens are stored |
| `SETTINGS_FILE` | `settings.json` next to `TOKEN_FILE` | Where the setup steps save their settings |

**Server and webhooks**

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port for the web interface, webhooks and `/healthz` |
| `WEBHOOK_SECRET` | generated on first start | Random secret in the webhook path |
| `PUBLIC_BASE_URL` | unset | Public HTTPS URL that reaches `PORT` (a tunnel or your domain). Needed to register webhooks. The deployment sets it from `DOMAIN` |
| `SPEND_ALERT_THRESHOLD_PENCE` | `5000` | Feed item for single spends of this many pence or more; `0` disables |
| `FEED_IMAGE_URL` | a placeholder icon | Image shown on feed items |

**Database**

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | unset | Postgres connection string. Enables the database, dashboard and agent tools |
| `AGENT_DATABASE_URL` | `DATABASE_URL` | Connection for agent queries, ideally a [read-only role](#using-it-from-an-agent-mcp) |
| `SYNC_INTERVAL_MINUTES` | `15` | How often `serve` re-syncs from the API; `0` disables |
| `SYNC_RECONCILE_DAYS` | `14` | How many days back each periodic sync re-reads |

**Web interface and agents**

| Variable | Default | Description |
| --- | --- | --- |
| `WEB_PASSWORD` | from setup | Password for the web interface |
| `SESSION_SECRET` | derived | Key for signing session cookies. Default: derived from the password and the webhook secret |
| `AGENT_API_TOKEN` | unset | An extra bearer token for the MCP endpoint at `/mcp`, alongside any made in Settings |
| `TRUST_PROXY` | unset | Set to `1` behind a reverse proxy, so login rate limiting uses `X-Forwarded-For` (and, without `PUBLIC_BASE_URL`, the redirect URL uses `X-Forwarded-Proto` and `-Host`) |

## Receiving transaction webhooks

Monzo delivers webhooks to a public HTTPS URL. On a [deployed server](#deploying-to-a-server) that is your
domain, and the Settings page registers it for you. Locally, use a tunnel:

1. In a second terminal, start one and copy the HTTPS URL it prints:
   ```sh
   cloudflared tunnel --url http://localhost:3000    # or: ngrok http 3000
   ```
2. Put that URL in `.env`:
   ```ini
   PUBLIC_BASE_URL=https://random-words.trycloudflare.com
   ```
   The web interface then uses it for the Monzo Redirect URL too. That only matters if you connect Monzo again:
   add `https://random-words.trycloudflare.com/oauth/callback` to the client's Redirect URLs first.
3. Restart `npm run serve` and press **Register webhook** in Settings, or do both at once:
   ```sh
   npm run serve -- --register      # registers the webhook for every account (idempotently), then serves
   ```

Make a card payment and it shows up within seconds (in the logs, the database and the dashboard). Quick tunnels
get a new URL each time they start: update `PUBLIC_BASE_URL` and run `--register` again, and remove the old
registration with `npm run cli -- webhooks list` and `webhooks delete <id>`.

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

The [quick start](#quick-start-local) sets it up, and `serve` creates the schema. From the command line,
`db sync` loads transactions (`--full` for everything, within 5 minutes of connecting). Other database commands:
`db migrate` (create or upgrade the schema; `serve` and `db sync` do this automatically), `db status`, and
`db watch`, which prints transactions live as they are stored.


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
login | logout | whoami          (login: from the terminal, instead of the web interface)
accounts | balance | pots
transactions [--since ISO] [--limit N]
annotate <txId> key=value...
pot-deposit <potId> <amount> | pot-withdraw <potId> <amount>   (amount in pounds)
feed --title T [--body B] [--image URL] [--url URL] [--bg #hex]
webhooks list | register [url] | sync | delete <id> | delete-all
db migrate | sync [--since ISO] [--full] | import <file.csv> [--dry-run] | watch | status
serve [--register]
secret                           (print a random secret)
```

Commands that act on one account (`balance`, `pots`, `transactions`, `pot-*`, `feed`, `db import`) accept
`--account <id>` and default to your personal account; `webhooks` and `db sync` cover every account unless given `--account`, and `serve` always does. Run `npm run cli -- --help` for details.

## Troubleshooting

**`forbidden.insufficient_permissions` after logging in.** Open the Monzo app and approve access for your client.
Monzo asks after every new login (Strong Customer Authentication). With a joint account it may ask separately for
that account; until you approve, it shows a sync error and the other accounts carry on.

**Lost the setup code.** It is printed each time the server starts, until a password is chosen:
`docker compose -f deploy/docker-compose.yml logs app | grep setup_code`, or restart the server for a new one.

**Forgot the password.** Stop the server, delete `web_password_hash` from `settings.json` (in `.data/` or the
`appdata` volume), and start it again: it prints a new setup code. Or set `WEB_PASSWORD`.

**Monzo says the redirect URI is invalid, or the browser goes nowhere after the magic link.** The client's
Redirect URL on developers.monzo.com must match character for character, including `http`/`https`, the port and
any trailing slash. **Settings** shows the exact value the web interface uses. For `cli login` it is
`MONZO_REDIRECT_URI` (default `http://localhost:8765/oauth/callback`), which must be on `localhost`.

**`cli login` fails with `EADDRINUSE`.** Something else is using port 8765. Stop it, or change the port in both
`MONZO_REDIRECT_URI` and the client's Redirect URL.

**Only 90 days of history.** Monzo only serves older transactions in the first 5 minutes after a login. Log in
again, approve in the app, and run `npm run cli -- db sync --full` (or press **Import full history**) straight
away, or [import the CSV export](#importing-history-from-monzos-export).

**Logged out every ~6 hours.** Your client is not Confidential, so Monzo issues no refresh token. Create a new
client with Confidentiality set to Confidential, enter it under **Settings > Monzo > Change client** (or in
`MONZO_CLIENT_ID` and `MONZO_CLIENT_SECRET`), and connect again.

**Webhooks never arrive.** Check `npm run cli -- webhooks list` shows your current URL, that the URL is reachable
from the internet (`curl https://<your-url>/healthz` should print `{"ok":true}`), and that the webhook secret hasn't
changed since you registered (it is kept in `settings.json`; deleting that file makes a new one). Transactions still arrive through the 15-minute sync in the meantime.

**The deployment has no HTTPS certificate.** Caddy needs the domain's DNS to point at the server and ports 80 and
443 open to the internet. `docker compose -f deploy/docker-compose.yml logs caddy` says what went wrong.

**The dashboard is empty and Settings says "Set DATABASE_URL".** The database isn't configured: set
`DATABASE_URL` (the local `.env.example` and the Docker deployment both do) and restart `serve`.

## Development

```sh
npm install
docker compose up -d   # Postgres for the database tests (also creates the mymonzo_test database)
npm run dev       # runs `serve` and restarts on changes
npm run demo      # the web interface over made-up data (see "Try the demo")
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
src/settings.ts settings saved by the setup steps (Monzo client, password hash, generated secrets)
src/cli.ts      command line entry point
src/demo.ts     demo mode: made-up data and an in-memory Monzo API
docs/           README screenshots (taken from `npm run demo`)
```

Contributions are welcome. Please open an issue to discuss larger changes first, and make sure
`npm run typecheck` and `npm test` pass before sending a pull request.

## Notes on the Monzo API

- The personal API is for your own account only; it is not for building apps for other people.
- Amounts are integers in minor units (pence); negative means money out.
- After the first 5 minutes of a login, transaction history is limited to the last 90 days.
- Access tokens last about 6 hours. Only confidential clients get refresh tokens, which are single use.

## License

[MIT](LICENSE). Monzo is a trademark of Monzo Bank Ltd; this project is independent and not endorsed by Monzo.
