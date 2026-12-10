# mymonzo

A personal integration with the [Monzo developer API](https://docs.monzo.com). It:

- logs in with OAuth and keeps the access token fresh (refresh tokens are rotated and persisted),
- subscribes to **transaction webhooks** and runs your own handlers on every `transaction.created` event,
- creates **feed items** in the Monzo app (from handlers or the CLI),
- covers the rest of the personal API: accounts, balance, transactions, metadata annotations, pots, attachments and receipts.

TypeScript on Node 22+, with no runtime dependencies (built-in `fetch` and `node:http`).

## Setup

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
serve [--register]
secret
```

All commands accept `--account <id>`. Run `npm run cli -- --help` for details.

## Development

```sh
npm test          # vitest, no network: the Monzo API is faked
npm run typecheck
npm run build     # compiles to dist/; then `npm start` runs the server
```

Layout:

```
src/monzo/      API client, OAuth, types, transaction helpers
src/handlers/   webhook dispatcher and built-in handlers
src/server/     webhook HTTP server and verification
src/store/      token persistence
src/cli.ts      command line entry point
```

## Notes on the Monzo API

- The personal API is for your own account only; it is not for building apps for other people.
- Amounts are integers in minor units (pence); negative means money out.
- After the first 5 minutes of a login, transaction history is limited to the last 90 days.
- Access tokens last about 6 hours. Only confidential clients get refresh tokens, which are single use.
