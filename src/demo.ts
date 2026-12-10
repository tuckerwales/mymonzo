/**
 * Demo mode: the web interface over made-up data, with no Monzo account needed.
 *
 *   npm run demo        # then open http://localhost:3000 and log in with the password "demo"
 *
 * It fills a separate database (DEMO_DATABASE_URL, default mymonzo_demo on the `docker compose`
 * Postgres, created if missing) with about a year of invented transactions for a personal and a
 * joint account, and answers the Monzo API from memory. Nothing is sent to Monzo and nothing is
 * read from .data/. The README screenshots are taken from this.
 */
import pg from "pg";
import { createApp } from "./app.js";
import { loadConfig, loadDotEnv, webhookUrl } from "./config.js";
import { createPool } from "./db/pool.js";
import { migrate } from "./db/migrations.js";
import { TransactionRepository } from "./db/repository.js";
import { consoleLogger } from "./logger.js";
import type { Account, Merchant, Pot, Transaction } from "./monzo/types.js";
import { InstanceSettings, MemorySettingsFile } from "./settings.js";
import { MemoryTokenStore } from "./store/tokenStore.js";

const DEMO_PASSWORD = "demo";

// ---- Made-up accounts ------------------------------------------------------

const owner = (first: string, last = "Taylor") => ({ user_id: `user_${first.toLowerCase()}`, preferred_name: `${first} ${last}`, preferred_first_name: first });
const PERSONAL = "acc_demo_personal";
const JOINT = "acc_demo_joint";
const ACCOUNTS: Account[] = [
  { id: PERSONAL, type: "uk_retail", description: "user_alex", currency: "GBP", country_code: "GB", closed: false,
    created: "2019-03-02T10:00:00Z", owners: [owner("Alex")], sort_code: "040004", account_number: "11112222" },
  { id: JOINT, type: "uk_retail_joint", description: "joint", currency: "GBP", country_code: "GB", closed: false,
    created: "2021-06-12T10:00:00Z", owners: [owner("Alex"), owner("Sam", "Rivera")], sort_code: "040004", account_number: "33334444" },
];

const pot = (id: string, name: string, balance: number, goal?: number): Pot => ({
  id, name, style: "", balance, currency: "GBP", goal_amount: goal, created: "2023-01-01T00:00:00Z", updated: new Date().toISOString(), deleted: false,
});
const POTS: Record<string, Pot[]> = {
  [PERSONAL]: [pot("pot_demo_rainy", "Rainy day", 486_000), pot("pot_demo_holiday", "Lisbon trip", 124_000, 200_000), pot("pot_demo_laptop", "New laptop", 62_000, 150_000)],
  [JOINT]: [pot("pot_demo_bills", "Bills", 41_000)],
};

// ---- Made-up merchants -----------------------------------------------------

interface Shop { name: string; category: string; emoji: string; min: number; max: number; online?: boolean; city?: string }
const shop = (name: string, category: string, emoji: string, min: number, max: number, extra: Partial<Shop> = {}): Shop =>
  ({ name, category, emoji, min, max, city: "London", ...extra });

const COFFEE = [shop("Grind", "eating_out", "☕", 320, 480), shop("Pret A Manger", "eating_out", "🥐", 380, 890)];
const LUNCH = [shop("Leon", "eating_out", "🥗", 780, 1250), shop("Itsu", "eating_out", "🍣", 690, 1150), shop("Franco Manca", "eating_out", "🍕", 1200, 2600)];
const TRANSPORT = [shop("TfL", "transport", "🚇", 280, 890), shop("Uber", "transport", "🚕", 950, 2400, { online: true }), shop("Lime", "transport", "🛴", 250, 600, { online: true })];
const GROCERIES = [shop("Sainsbury's", "groceries", "🛒", 1800, 9200), shop("Tesco", "groceries", "🛒", 900, 4800), shop("Waitrose", "groceries", "🛒", 2500, 8900), shop("Ocado", "groceries", "🛒", 6500, 13_000, { online: true })];
const TREATS = [
  shop("Deliveroo", "eating_out", "🛵", 1800, 3900, { online: true }),
  shop("The Crown & Anchor", "entertainment", "🍺", 1100, 4200),
  shop("Amazon", "shopping", "📦", 899, 6499, { online: true }),
  shop("Waterstones", "shopping", "📚", 999, 2800),
  shop("Boots", "personal_care", "💊", 450, 2200),
  shop("Everyman Cinema", "entertainment", "🎬", 1450, 3200),
  shop("Uniqlo", "shopping", "👕", 1990, 7900),
  shop("Trainline", "transport", "🚆", 2400, 8900, { online: true }),
];
const SUBSCRIPTIONS: Array<Shop & { day: number; account: string }> = [
  { ...shop("Spotify", "entertainment", "🎧", 1199, 1199, { online: true }), day: 3, account: PERSONAL },
  { ...shop("Netflix", "entertainment", "📺", 1099, 1099, { online: true }), day: 9, account: JOINT },
  { ...shop("PureGym", "personal_care", "🏋️", 2799, 2799, { online: true }), day: 1, account: PERSONAL },
  { ...shop("Three", "bills", "📱", 1600, 1600, { online: true }), day: 14, account: PERSONAL },
  { ...shop("Octopus Energy", "bills", "⚡", 9800, 14_500, { online: true }), day: 5, account: JOINT },
  { ...shop("Thames Water", "bills", "💧", 3700, 3700, { online: true }), day: 12, account: JOINT },
  { ...shop("Hyperoptic", "bills", "🌐", 3500, 3500, { online: true }), day: 18, account: JOINT },
];

// ---- Generator -------------------------------------------------------------

/** Small seeded PRNG, so every run (and every screenshot) shows the same data. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateTransactions(now: Date): Transaction[] {
  const rand = prng(42);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const between = (min: number, max: number) => Math.round(min + rand() * (max - min));
  const txs: Transaction[] = [];
  let n = 0;

  const merchantFor = (s: Shop): Merchant => {
    const slug = s.name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    return {
      id: `merch_demo_${slug}`, group_id: `grp_demo_${slug}`, name: s.name, logo: "", emoji: s.emoji, category: s.category,
      online: s.online ?? false, atm: false,
      address: { address: "", city: s.online ? "" : (s.city ?? "London"), country: "GB", latitude: 51.5, longitude: -0.12, postcode: "", region: "" },
    };
  };
  const base = (account: string, at: Date, amount: number) => {
    const ageHours = (now.getTime() - at.getTime()) / 3_600_000;
    return {
      id: `tx_demo_${String(++n).padStart(5, "0")}`, account_id: account, amount, currency: "GBP",
      created: at.toISOString(), settled: ageHours < 30 ? "" : new Date(at.getTime() + 36 * 3_600_000).toISOString(),
      updated: at.toISOString(), notes: "", is_load: false, metadata: {} as Record<string, string>,
    };
  };
  const card = (account: string, at: Date, s: Shop, amount = between(s.min, s.max)) => {
    txs.push({ ...base(account, at, -amount), description: s.name.toUpperCase(), merchant: merchantFor(s), category: s.category, scheme: "mastercard" });
  };
  const transfer = (account: string, at: Date, amount: number, name: string, category: string, counterparty: Record<string, string> = {}) => {
    txs.push({ ...base(account, at, amount), description: name, merchant: null, category, scheme: "payport_faster_payments", counterparty: { name, ...counterparty } });
  };
  const potMove = (account: string, at: Date, amount: number, p: Pot) => {
    txs.push({ ...base(account, at, amount), description: p.id, merchant: null, category: "savings", scheme: "uk_retail_pot", metadata: { pot_id: p.id } });
  };

  const start = new Date(now);
  start.setUTCMonth(start.getUTCMonth() - 13, 1);
  start.setUTCHours(0, 0, 0, 0);
  const at = (day: Date, hour: number) => {
    const d = new Date(day);
    d.setUTCHours(hour, Math.floor(rand() * 60), Math.floor(rand() * 60));
    return d;
  };

  for (const day = new Date(start); day <= now; day.setUTCDate(day.getUTCDate() + 1)) {
    const dom = day.getUTCDate();
    const weekday = day.getUTCDay() >= 1 && day.getUTCDay() <= 5;
    const december = day.getUTCMonth() === 11;
    const ok = (hour: number) => at(day, hour) <= now;

    // Monthly: salary, rent, savings, bills.
    if (dom === 25 && ok(6)) {
      transfer(PERSONAL, at(day, 6), 318_500, "NORTHWIND LTD", "income", { account_number: "55556666", sort_code: "200000" });
      if (ok(9)) potMove(PERSONAL, at(day, 9), -30_000, POTS[PERSONAL]![0]!);
      if (ok(9)) potMove(PERSONAL, at(day, 9), -15_000, POTS[PERSONAL]![1]!);
    }
    if (dom === 26 && ok(8)) {
      // Alex and Sam both top up the joint account.
      const t = at(day, 8);
      transfer(PERSONAL, t, -120_000, "Joint account", "transfers", { account_id: JOINT, account_number: "33334444", sort_code: "040004" });
      transfer(JOINT, new Date(t.getTime() + 2000), 120_000, "Alex Taylor", "transfers", { account_id: PERSONAL, account_number: "11112222", sort_code: "040004" });
      transfer(JOINT, at(day, 10), 120_000, "Sam Rivera", "transfers", { account_number: "77778888", sort_code: "090128" });
    }
    if (dom === 1 && ok(7)) transfer(JOINT, at(day, 7), -175_000, "Hartley Lettings", "bills", { account_number: "99990000", sort_code: "309634" });
    if (dom === 2 && ok(7)) transfer(JOINT, at(day, 7), -16_300, "Camden Council Tax", "bills", { account_number: "12340000", sort_code: "600001" });
    for (const s of SUBSCRIPTIONS) if (dom === s.day && ok(4)) card(s.account, at(day, 4), s);

    // Daily life.
    if (weekday && rand() < 0.7 && ok(8)) card(PERSONAL, at(day, 8), pick(COFFEE));
    if (weekday && rand() < 0.85 && ok(8)) card(PERSONAL, at(day, 8), TRANSPORT[0]!);
    if (weekday && rand() < 0.55 && ok(12)) card(PERSONAL, at(day, 12), pick(LUNCH));
    if (rand() < 0.12 && ok(22)) card(PERSONAL, at(day, 22), TRANSPORT[1]!);
    if (rand() < 0.08 && ok(18)) card(PERSONAL, at(day, 18), TRANSPORT[2]!);
    if (rand() < (weekday ? 0.28 : 0.55) && ok(18)) card(JOINT, at(day, 18), pick(GROCERIES));
    if (rand() < (december ? 0.55 : 0.3) && ok(19)) {
      const s = pick(TREATS);
      card(rand() < 0.75 ? PERSONAL : JOINT, at(day, 19), s, december && s.category === "shopping" ? between(s.min * 2, s.max * 2) : undefined);
    }
  }

  // A few things to make the list interesting.
  const daysAgo = (d: number, hour: number) => {
    const t = new Date(now.getTime() - d * 86_400_000);
    t.setUTCHours(hour, 17, 0, 0);
    return t;
  };
  card(PERSONAL, daysAgo(40, 15), shop("Apple", "shopping", "🍎", 0, 0, { online: true }), 59_900);
  txs.push({ ...base(PERSONAL, daysAgo(3, 21), -4200), description: "DISHOOM", category: "eating_out", scheme: "mastercard",
    merchant: merchantFor(shop("Dishoom", "eating_out", "🍛", 0, 0)), decline_reason: "INSUFFICIENT_FUNDS", settled: "" });
  transfer(PERSONAL, daysAgo(6, 20), 2350, "Jamie Okafor", "general", { account_number: "24681357", sort_code: "070093" });
  const pub = txs.find((t) => t.description === "THE CROWN & ANCHOR" && new Date(t.created) > daysAgo(30, 0));
  if (pub) pub.notes = "Jamie's birthday drinks";

  return txs.filter((t) => new Date(t.created) <= now);
}

// ---- Fake Monzo API --------------------------------------------------------

function fakeMonzoFetch(balances: Map<string, number>, hookUrl: () => string | undefined): typeof fetch {
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init.method ?? "GET").toUpperCase();
    const account = url.searchParams.get("account_id") ?? url.searchParams.get("current_account_id") ?? PERSONAL;
    switch (`${method} ${url.pathname}`) {
      case "GET /ping/whoami":
        return respond({ authenticated: true, client_id: "oauth2client_demo", user_id: "user_alex" });
      case "GET /accounts":
        return respond({ accounts: ACCOUNTS });
      case "GET /balance": {
        const balance = balances.get(account) ?? 0;
        const pots = (POTS[account] ?? []).reduce((a, p) => a + p.balance, 0);
        return respond({ balance, total_balance: balance + pots, currency: "GBP", spend_today: 0 });
      }
      case "GET /pots":
        return respond({ pots: POTS[account] ?? [] });
      case "GET /transactions":
        return respond({ transactions: [] });
      case "GET /webhooks": {
        const u = hookUrl();
        return respond({ webhooks: u ? [{ id: `webhook_demo_${account}`, account_id: account, url: u }] : [] });
      }
      case "POST /webhooks":
        return respond({ webhook: { id: `webhook_demo_${account}`, account_id: account, url: hookUrl() } });
      default:
        return respond({ code: "demo.not_available", message: "Not available in demo mode" }, 400);
    }
  }) as typeof fetch;
}

// ---- Main ------------------------------------------------------------------

async function ensureDatabase(url: string) {
  const name = new URL(url).pathname.slice(1);
  if (!/_demo$/.test(name)) throw new Error(`DEMO_DATABASE_URL must name a database ending in _demo (it is wiped): got "${name}"`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!rowCount) await client.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
  } finally {
    await client.end();
  }
}

async function main() {
  loadDotEnv();
  const databaseUrl = process.env.DEMO_DATABASE_URL ?? "postgres://mymonzo:mymonzo@localhost:5432/mymonzo_demo";
  await ensureDatabase(databaseUrl);

  const pool = createPool(databaseUrl);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
  const repo = new TransactionRepository(pool);

  const now = new Date();
  const txs = generateTransactions(now);
  const balances = new Map<string, number>();
  for (const a of ACCOUNTS) {
    await repo.upsertAccount(a);
    await repo.upsertPots(a.id, POTS[a.id] ?? []);
  }
  // Imports don't notify, but this is a fresh database with no listeners anyway.
  for (const tx of txs) {
    await repo.upsertTransaction(tx, "sync");
  }
  // Pick opening balances so today's balances look like a real account's.
  const target: Record<string, number> = { [PERSONAL]: 243_816, [JOINT]: 131_207 };
  for (const a of ACCOUNTS) balances.set(a.id, target[a.id]!);
  for (const a of ACCOUNTS) {
    const balance = balances.get(a.id)!;
    const pots = (POTS[a.id] ?? []).reduce((s, p) => s + p.balance, 0);
    await repo.recordBalance(a.id, { balance, total_balance: balance + pots, currency: "GBP", spend_today: 0 });
    await repo.recordSync(a.id, { since: undefined, count: txs.filter((t) => t.account_id === a.id).length });
  }

  const config = {
    ...loadConfig({ PORT: process.env.PORT ?? "3000" }),
    databaseUrl,
    publicBaseUrl: "https://money.example.com",
    // Shown on the Settings page; the demo never starts the sync timer.
    syncIntervalMinutes: 15,
    spendAlertThresholdPence: 0,
    webPassword: DEMO_PASSWORD,
  };
  config.oauth = { ...config.oauth, fetch: fakeMonzoFetch(balances, () => webhookUrl(config)) };
  // As if saved by the setup steps, so the Settings page looks like a real install's.
  const settings = await InstanceSettings.open(
    config,
    new MemorySettingsFile({ monzo_client_id: "oauth2client_demo", monzo_client_secret: "mnzconf.demo", webhook_secret: "demo-webhook-secret" }),
  );
  const tokenStore = new MemoryTokenStore({
    access_token: "demo", refresh_token: "demo", expires_at: Date.now() + 365 * 86_400_000,
    token_type: "Bearer", user_id: "user_alex", client_id: "oauth2client_demo",
  });

  const { server, close } = await createApp({ config, settings, log: consoleLogger, tokenStore, pool, verifyWebhooks: false });
  await new Promise<void>((resolve) => server.listen(config.port, resolve));
  console.log(`\nDemo running with ${txs.length} made-up transactions.\n` +
    `Open http://localhost:${config.port} and log in with the password "${DEMO_PASSWORD}". Ctrl+C to stop.\n`);

  const stop = () => server.close(() => void close().then(() => process.exit(0)));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
