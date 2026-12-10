#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { createApp, createMonzoClient } from "./app.js";
import { loadConfig, loadDotEnv, webhookUrl, type AppConfig } from "./config.js";
import { consoleLogger } from "./logger.js";
import { interactiveLogin } from "./login.js";
import { formatMoney, parseMajorUnits } from "./money.js";
import type { MonzoClient } from "./monzo/client.js";
import { MonzoApiError, NotAuthenticatedError } from "./monzo/errors.js";
import { counterpartyName } from "./monzo/transactions.js";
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

Server
  serve [--register]            Run the webhook receiver (optionally sync the webhook first)
  secret                        Generate a random WEBHOOK_SECRET

Global options
  --account <id>                Use this account instead of MONZO_ACCOUNT_ID / the default
`;

async function resolveAccountId(monzo: MonzoClient, config: AppConfig, flag?: string): Promise<string> {
  return flag ?? config.accountId ?? (await monzo.getDefaultAccount()).id;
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
  const tokenStore = new FileTokenStore(config.tokenFile);
  const monzo = createMonzoClient(config, tokenStore);
  const account = () => resolveAccountId(monzo, config, values.account);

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
    case "accounts":
      for (const a of await monzo.listAccounts()) {
        console.log(`${a.id}  ${a.type.padEnd(16)} ${a.closed ? "closed" : "open  "}  ${a.description}`);
      }
      return;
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
      const accountId = await account();
      switch (sub) {
        case undefined:
        case "list": {
          const hooks = await monzo.listWebhooks(accountId);
          if (hooks.length === 0) console.log("No webhooks registered.");
          for (const h of hooks) console.log(`${h.id}  ${h.url}`);
          return;
        }
        case "register": {
          const hook = await monzo.registerWebhook(accountId, arg ?? webhookUrl(config));
          console.log(`Registered ${hook.id} -> ${hook.url}`);
          return;
        }
        case "sync": {
          const { webhook, created } = await monzo.ensureWebhook(accountId, webhookUrl(config));
          console.log(`${created ? "Registered" : "Already registered"}: ${webhook.id} -> ${webhook.url}`);
          return;
        }
        case "delete":
          if (!arg) throw new Error("Usage: webhooks delete <id>");
          await monzo.deleteWebhook(arg);
          console.log(`Deleted ${arg}.`);
          return;
        case "delete-all": {
          const hooks = await monzo.listWebhooks(accountId);
          for (const h of hooks) await monzo.deleteWebhook(h.id);
          console.log(`Deleted ${hooks.length} webhook(s).`);
          return;
        }
        default:
          throw new Error(`Unknown webhooks subcommand: ${sub}`);
      }
    }
    case "serve": {
      const { server } = createApp({ config, log: consoleLogger, tokenStore });
      if (values.register) {
        const accountId = await account();
        const { webhook, created } = await monzo.ensureWebhook(accountId, webhookUrl(config));
        consoleLogger.info(created ? "registered webhook" : "webhook already registered", { id: webhook.id });
      }
      await new Promise<void>((resolve) => server.listen(config.port, resolve));
      consoleLogger.info("listening for Monzo webhooks", { port: config.port, path: "/webhooks/monzo/<secret>" });
      const shutdown = () => {
        consoleLogger.info("shutting down");
        server.close(async () => {
          await server.idle();
          process.exit(0);
        });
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
