#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { createApp, createMonzoClient } from "./app.js";
import { loadConfig, loadDotEnv, webhookUrl, type AppConfig } from "./config.js";
import { TRANSACTIONS_CHANNEL, migrate } from "./db/migrations.js";
import { createPool } from "./db/pool.js";
import { TransactionRepository } from "./db/repository.js";
import { syncAccount } from "./db/sync.js";
import { importMonzoExport, resolveImportAccount } from "./import/importer.js";
import { readFile } from "node:fs/promises";
import { consoleLogger } from "./logger.js";
import { interactiveLogin } from "./login.js";
import { formatMoney, parseMajorUnits } from "./money.js";
import type { MonzoClient } from "./monzo/client.js";
import { MonzoApiError, NotAuthenticatedError } from "./monzo/errors.js";
import { counterpartyName } from "./monzo/transactions.js";
import { accountLabel, ensureWebhooks, resolveAccounts } from "./monzo/accounts.js";
import { InstanceSettings, SettingsFile } from "./settings.js";
import { FileTokenStore } from "./store/tokenStore.js";

const HELP = `mymonzo: personal Monzo API integration

Usage: npm run cli -- <command> [options]

Auth
  login                         Log in via OAuth (opens a localhost callback listener)
  logout                        Revoke the current access token
  whoami                        Show the authenticated user

Accounts and money
  accounts                      List accounts
  balance                       Show balance of the default account
  transactions [--since ISO] [--limit N]
  annotate <txId> key=value...  Set metadata on a transaction (empty value deletes)
  pots                          List pots
  pot-deposit <potId> <amount>  Move money into a pot (amount in pounds, e.g. 12.50)
  pot-withdraw <potId> <amount> Move money out of a pot

Feed
  feed --title T [--body B] [--image URL] [--url URL] [--bg #hex] [--title-color #hex] [--body-color #hex]

Webhooks
  webhooks list                 List registered webhooks
  webhooks register [url]       Register a webhook (default: PUBLIC_BASE_URL + secret path)
  webhooks sync                 Ensure exactly one webhook for our URL is registered
  webhooks delete <id>          Delete a webhook
  webhooks delete-all           Delete every webhook on the account

Database (needs DATABASE_URL)
  db migrate                    Create or upgrade the schema
  db sync [--since ISO] [--full]
                                Pull transactions, pots and balance from the API into Postgres.
                                Default: the last 89 days on first run, then a 14 day re-read.
                                --full fetches all history (only within 5 minutes of login)
  db import <file.csv> [--dry-run]
                                Import a Monzo CSV export (the auto-export Google Sheet's
                                transactions tab downloaded as CSV, or the app's CSV export).
                                Fills in history older than the API's 90 days
  db watch                      Print transactions as they are stored, in real time
  db status                     Show what is stored and when it was last synced

Server
  serve [--register]            Run the web interface and webhook receiver (optionally sync the
                                webhook first). On first start, open it in a browser to set up.
                                With DATABASE_URL set it also stores every transaction and re-syncs
                                every SYNC_INTERVAL_MINUTES
  secret                        Generate a random secret

Global options
  --account <id>                Act on this account only. Single-account commands (balance,
                                transactions, pots, feed...) otherwise use your personal account;
                                webhooks and db sync cover every account (personal and joint)
`;

/** The account for single-account commands: --account, else the first account (personal). */
async function resolveAccountId(monzo: MonzoClient, config: AppConfig, flag?: string): Promise<string> {
  return flag ?? (await resolveAccounts(monzo, config))[0]!.id;
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      account: { type: "string" },
      since: { type: "string" },
      limit: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      image: { type: "string" },
      url: { type: "string" },
      bg: { type: "string" },
      "title-color": { type: "string" },
      "body-color": { type: "string" },
      register: { type: "boolean" },
      full: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...args] = positionals;

  if (!command || values.help || command === "help") {
    console.log(HELP);
    return;
  }
  if (command === "secret") {
    console.log(randomBytes(32).toString("base64url"));
    return;
  }

  loadDotEnv();
  const config = loadConfig();
  // Fill in what the setup wizard saved. Commands that need the webhook secret create one if missing.
  const settings = await InstanceSettings.open(config, new SettingsFile(config.settingsFile), {
    generate: command === "serve" || command === "webhooks",
  });
  const needsClient = !["serve", "db", "secret"].includes(command);
  if (needsClient && !settings.hasMonzoClient) {
    throw new Error(
      "No Monzo API client is set up yet. Run `npm run serve` and open the web interface to set it up,\n" +
        "or set MONZO_CLIENT_ID and MONZO_CLIENT_SECRET (see .env.example).",
    );
  }
  const tokenStore = new FileTokenStore(config.tokenFile);
  const monzo = createMonzoClient(config, tokenStore);
  const account = () => resolveAccountId(monzo, config, values.account);
  /** Every account in use, or just --account. */
  const allAccounts = async () =>
    (await resolveAccounts(monzo, config)).filter((a) => !values.account || a.id === values.account);

  switch (command) {
    case "login": {
      const tokens = await interactiveLogin(config.oauth, {
        onUrl: (url) => console.log(`Open this URL in your browser to log in to Monzo:\n\n  ${url}\n`),
      });
      await tokenStore.save(tokens);
      console.log(`Saved tokens for ${tokens.user_id} to ${config.tokenFile}.`);
      if (!tokens.refresh_token) {
        console.log("No refresh token was issued (non-confidential client): you will need to log in again in ~6 hours.");
      }
      console.log("Now approve access in the Monzo app, then run `npm run cli -- whoami`.");
      return;
    }
    case "logout":
      await monzo.logout();
      console.log("Access token revoked.");
      return;
    case "whoami":
      console.log(await monzo.whoAmI());
      return;
    case "accounts": {
      const used = new Set((await resolveAccounts(monzo, config).catch(() => [])).map((a) => a.id));
      for (const a of await monzo.listAccounts()) {
        console.log(`${used.has(a.id) ? "*" : " "} ${a.id}  ${a.type.padEnd(16)} ${a.closed ? "closed" : "open  "}  ${accountLabel(a)}`);
      }
      console.log("\n* = used by mymonzo (set MONZO_ACCOUNT_IDS to choose)");
      return;
    }
    case "balance": {
      const b = await monzo.getBalance(await account());
      console.log(`Balance:       ${formatMoney(b.balance, b.currency)}`);
      console.log(`Incl. pots:    ${formatMoney(b.total_balance, b.currency)}`);
      console.log(`Spent today:   ${formatMoney(b.spend_today, b.currency)}`);
      return;
    }
    case "transactions": {
      const txs = await monzo.listTransactions(await account(), {
        since: values.since,
        limit: values.limit ? Number(values.limit) : 20,
        expandMerchant: true,
      });
      for (const tx of txs) {
        const amount = formatMoney(tx.amount, tx.currency).padStart(12);
        console.log(`${tx.created.slice(0, 16)}  ${amount}  ${counterpartyName(tx)}  ${tx.id}`);
      }
      return;
    }
    case "annotate": {
      const [txId, ...pairs] = args;
      if (!txId || pairs.length === 0) throw new Error("Usage: annotate <txId> key=value...");
      const metadata = Object.fromEntries(
        pairs.map((p) => {
          const i = p.indexOf("=");
          if (i < 1) throw new Error(`Expected key=value, got ${p}`);
          return [p.slice(0, i), p.slice(i + 1)];
        }),
      );
      const tx = await monzo.annotateTransaction(txId, metadata);
      console.log(tx.metadata);
      return;
    }
    case "pots": {
      for (const p of await monzo.listPots(await account())) {
        if (p.deleted) continue;
        console.log(`${p.id}  ${formatMoney(p.balance, p.currency).padStart(12)}  ${p.name}`);
      }
      return;
    }
    case "pot-deposit":
    case "pot-withdraw": {
      const [potId, amount] = args;
      if (!potId || !amount) throw new Error(`Usage: ${command} <potId> <amount>`);
      const pence = parseMajorUnits(amount);
      const pot =
        command === "pot-deposit"
          ? await monzo.depositIntoPot(potId, await account(), pence)
          : await monzo.withdrawFromPot(potId, await account(), pence);
      console.log(`${pot.name} now holds ${formatMoney(pot.balance, pot.currency)}.`);
      return;
    }
    case "feed": {
      if (!values.title) throw new Error("--title is required");
      await monzo.createFeedItem({
        account_id: await account(),
        url: values.url,
        params: {
          title: values.title,
          body: values.body,
          image_url: values.image ?? config.feedImageUrl,
          background_color: values.bg,
          title_color: values["title-color"],
          body_color: values["body-color"],
        },
      });
      console.log("Feed item created.");
      return;
    }
    case "webhooks": {
      const [sub, arg] = args;
      const accounts = await allAccounts();
      switch (sub) {
        case undefined:
        case "list": {
          for (const a of accounts) {
            const hooks = await monzo.listWebhooks(a.id);
            console.log(`${accountLabel(a)} (${a.id}): ${hooks.length ? "" : "no webhooks"}`);
            for (const h of hooks) console.log(`  ${h.id}  ${h.url}`);
          }
          return;
        }
        case "register": {
          for (const a of accounts) {
            const hook = await monzo.registerWebhook(a.id, arg ?? webhookUrl(config));
            console.log(`${accountLabel(a)}: registered ${hook.id} -> ${hook.url}`);
          }
          return;
        }
        case "sync": {
          for (const r of await ensureWebhooks(monzo, accounts.map((a) => a.id), webhookUrl(config))) {
            console.log(`${r.accountId}: ${r.created ? "registered" : "already registered"} ${r.webhookId}`);
          }
          return;
        }
        case "delete":
          if (!arg) throw new Error("Usage: webhooks delete <id>");
          await monzo.deleteWebhook(arg);
          console.log(`Deleted ${arg}.`);
          return;
        case "delete-all": {
          let deleted = 0;
          for (const a of accounts) {
            for (const h of await monzo.listWebhooks(a.id)) {
              await monzo.deleteWebhook(h.id);
              deleted++;
            }
          }
          console.log(`Deleted ${deleted} webhook(s).`);
          return;
        }
        default:
          throw new Error(`Unknown webhooks subcommand: ${sub}`);
      }
    }
    case "db": {
      if (!config.databaseUrl) throw new Error("DATABASE_URL is not set. See .env.example.");
      const pool = createPool(config.databaseUrl);
      const [sub] = args;
      try {
        switch (sub) {
          case "migrate": {
            const applied = await migrate(pool);
            console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Schema is up to date.");
            return;
          }
          case "sync": {
            await migrate(pool);
            for (const a of await allAccounts()) {
              const r = await syncAccount(monzo, new TransactionRepository(pool), a.id, {
                since: values.since,
                full: values.full,
                reconcileDays: config.syncReconcileDays,
                account: a,
              });
              console.log(`${accountLabel(a)} (${a.id}): synced since ${r.since ?? "the beginning"}: ${r.fetched} fetched, ${r.inserted} new, ${r.updated} changed.`);
            }
            return;
          }
          case "import": {
            const file = args[1];
            if (!file) throw new Error("Usage: db import <file.csv> [--account acc_...] [--dry-run]");
            await migrate(pool);
            const accountId = await resolveImportAccount(pool, values.account, async () => (await resolveAccounts(monzo, config)).map((a) => a.id));
            const r = await importMonzoExport(pool, await readFile(file, "utf8"), accountId, { dryRun: values["dry-run"] });
            const range = r.earliest ? ` from ${r.earliest.slice(0, 10)} to ${r.latest!.slice(0, 10)}` : "";
            console.log(`${r.dryRun ? "Dry run: would import" : "Imported"} ${r.rows} transactions into ${r.accountId}${range}: ${r.inserted} new, ${r.updated} updated, ${r.unchanged} already up to date.`);
            for (const e of r.errors.slice(0, 20)) console.log(`  line ${e.line}: ${e.message}`);
            if (r.errors.length > 20) console.log(`  ...and ${r.errors.length - 20} more rows that could not be read.`);
            return;
          }
          case "status": {
            const { rows } = await pool.query(`
              SELECT t.account_id, count(*)::int AS n, min(t.created) AS earliest, max(t.created) AS latest,
                     s.last_sync_at, s.last_error
              FROM transactions t LEFT JOIN sync_state s USING (account_id)
              GROUP BY t.account_id, s.last_sync_at, s.last_error`);
            if (rows.length === 0) console.log("No transactions stored yet. Run `npm run cli -- db sync`.");
            for (const r of rows) {
              console.log(`${r.account_id}: ${r.n} transactions, ${r.earliest?.toISOString()} to ${r.latest?.toISOString()}`);
              console.log(`  last sync: ${r.last_sync_at?.toISOString() ?? "never"}${r.last_error ? `, last error: ${r.last_error}` : ""}`);
            }
            return;
          }
          case "watch": {
            const client = await pool.connect();
            client.on("notification", (msg) => {
              const e = JSON.parse(msg.payload ?? "{}");
              const amount = formatMoney(e.amount, e.currency).padStart(12);
              console.log(`${new Date().toISOString().slice(11, 19)}  ${e.op.padEnd(6)} ${e.status.padEnd(8)} ${amount}  ${e.counterparty}  ${e.id}`);
            });
            await client.query(`LISTEN ${TRANSACTIONS_CHANNEL}`);
            console.log("Watching for transactions (Ctrl-C to stop)...");
            await new Promise<never>(() => {});
            return;
          }
          default:
            throw new Error("Usage: db migrate | sync | import <file> | watch | status");
        }
      } finally {
        if (sub !== "watch") await pool.end();
      }
    }
    case "serve": {
      const { server, pool, scheduler, close } = await createApp({ config, settings, log: consoleLogger, tokenStore });
      if (pool) {
        const applied = await migrate(pool);
        if (applied.length) consoleLogger.info("applied database migrations", { applied });
      }
      if (values.register && settings.hasMonzoClient) {
        // Not fatal: on a fresh server you connect Monzo from the web interface first.
        try {
          const accounts = await resolveAccounts(monzo, config);
          for (const r of await ensureWebhooks(monzo, accounts.map((a) => a.id), webhookUrl(config))) {
            consoleLogger.info(r.created ? "registered webhook" : "webhook already registered", { account: r.accountId, id: r.webhookId });
          }
        } catch (err) {
          consoleLogger.warn("could not register webhook yet", { error: err instanceof Error ? err.message : String(err) });
        }
      }
      await new Promise<void>((resolve) => server.listen(config.port, resolve));
      const webUrl = config.publicBaseUrl ?? `http://localhost:${config.port}`;
      consoleLogger.info("listening", {
        port: config.port,
        web: webUrl,
        mcp: settings.agentEnabled ? "/mcp" : "disabled (turn it on in Settings)",
      });
      const setupCode = settings.pendingSetupCode;
      if (setupCode) {
        consoleLogger.warn("setup needed: open the web interface and enter this setup code to choose a password", {
          url: webUrl,
          setup_code: setupCode,
        });
      } else if (!settings.hasMonzoClient) {
        consoleLogger.warn("no Monzo client yet: log in to the web interface to finish setup", { url: webUrl });
      }
      if (pool) scheduler?.start();
      const shutdown = () => {
        consoleLogger.info("shutting down");
        server.close(async () => {
          await server.idle();
          await close();
          process.exit(0);
        });
        // Live-update streams never end on their own.
        server.closeAllConnections();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      return;
    }
    default:
      throw new Error(`Unknown command: ${command}. Run with --help.`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  if (err instanceof MonzoApiError && err.needsAppApproval) {
    console.error("Monzo says this client is not yet approved. Open the Monzo app and approve access, then retry.");
  } else if (err instanceof NotAuthenticatedError) {
    console.error(err.message);
  } else {
    console.error(err instanceof Error ? err.message : err);
  }
  process.exitCode = 1;
});
