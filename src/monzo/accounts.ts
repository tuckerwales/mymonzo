import type { AppConfig } from "../config.js";
import type { MonzoClient } from "./client.js";
import type { Account } from "./types.js";

const TYPE_ORDER = ["uk_retail", "uk_retail_joint", "uk_business"];
const TYPE_NAMES: Record<string, string> = { uk_retail: "Personal", uk_retail_joint: "Joint", uk_business: "Business" };

/**
 * The accounts this app works with: MONZO_ACCOUNT_IDS if set, otherwise every open account of the
 * configured types (personal and joint by default). Personal accounts come first.
 */
export async function resolveAccounts(monzo: MonzoClient, config: Pick<AppConfig, "accountIds" | "accountTypes">): Promise<Account[]> {
  const all = await monzo.listAccounts();
  if (config.accountIds?.length) {
    return config.accountIds.map((id) => {
      const account = all.find((a) => a.id === id);
      if (!account) throw new Error(`Account ${id} (from MONZO_ACCOUNT_IDS) is not one of this login's accounts.`);
      return account;
    });
  }
  const picked = all.filter((a) => !a.closed && config.accountTypes.includes(a.type));
  if (picked.length === 0) throw new Error(`No open accounts of type ${config.accountTypes.join(" or ")} for this login.`);
  const rank = (t: string) => (TYPE_ORDER.indexOf(t) + 1 || 99);
  return picked.sort((a, b) => rank(a.type) - rank(b.type) || (a.created ?? "").localeCompare(b.created ?? ""));
}

/** "Personal", or "Joint (Alex & Sam)". */
export function accountLabel(a: Pick<Account, "type" | "owners">): string {
  const base = TYPE_NAMES[a.type] ?? a.type.replace(/^uk_/, "").replace(/_/g, " ");
  const names = (a.owners ?? []).map((o) => o.preferred_first_name || o.preferred_name).filter(Boolean);
  return a.type === "uk_retail_joint" && names.length ? `${base} (${names.join(" & ")})` : base;
}

/** Make sure each account has exactly one webhook for `url`. */
export async function ensureWebhooks(monzo: MonzoClient, accountIds: string[], url: string) {
  const results = [];
  for (const accountId of accountIds) {
    const { webhook, created } = await monzo.ensureWebhook(accountId, url);
    results.push({ accountId, webhookId: webhook.id, created });
  }
  return results;
}
