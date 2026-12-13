import { randomUUID } from "node:crypto";
import { MonzoApiError, NotAuthenticatedError } from "./errors.js";
import { MONZO_API_URL, refreshAccessToken, type OAuthClientConfig } from "./oauth.js";
import type { TokenStore } from "../store/tokenStore.js";
import type {
  Account,
  AccountType,
  Attachment,
  Balance,
  CreateFeedItemInput,
  Pot,
  Receipt,
  TokenSet,
  Transaction,
  Webhook,
  WhoAmI,
} from "./types.js";

type FormValue = string | number | boolean | undefined | null;
type Query = Record<string, FormValue | FormValue[]>;

interface RequestOptions {
  query?: Query;
  form?: Record<string, FormValue>;
  json?: unknown;
}

export interface MonzoClientOptions {
  tokenStore: TokenStore;
  /** Needed to refresh expired access tokens. Without it, an expired token is an error. */
  oauth?: OAuthClientConfig;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Refresh this many ms before the token actually expires. */
  refreshSkewMs?: number;
}

export interface ListTransactionsOptions {
  /** RFC 3339 timestamp or a transaction id. */
  since?: string;
  /** RFC 3339 timestamp. */
  before?: string;
  /** Max 100. */
  limit?: number;
  expandMerchant?: boolean;
}

/**
 * Typed client for the Monzo API. Handles bearer auth, form encoding, error decoding,
 * and transparently refreshes the access token when it expires (confidential clients only).
 */
export class MonzoClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly refreshSkewMs: number;
  private refreshing: Promise<TokenSet> | undefined;

  constructor(private readonly opts: MonzoClientOptions) {
    this.baseUrl = opts.baseUrl ?? opts.oauth?.apiBaseUrl ?? MONZO_API_URL;
    this.fetchImpl = opts.fetch ?? opts.oauth?.fetch ?? fetch;
    this.refreshSkewMs = opts.refreshSkewMs ?? 60_000;
  }

  // ---- Identity ---------------------------------------------------------

  whoAmI(): Promise<WhoAmI> {
    return this.request("GET", "/ping/whoami");
  }

  /** Invalidate the current access token. */
  async logout(): Promise<void> {
    await this.request("POST", "/oauth2/logout");
  }

  // ---- Accounts, balance, pots -------------------------------------------

  async listAccounts(accountType?: AccountType): Promise<Account[]> {
    const res = await this.request<{ accounts: Account[] }>("GET", "/accounts", {
      query: { account_type: accountType },
    });
    return res.accounts;
  }

  /** The first open personal current account, which is what most personal integrations want. */
  async getDefaultAccount(): Promise<Account> {
    const accounts = await this.listAccounts("uk_retail");
    const account = accounts.find((a) => !a.closed);
    if (!account) throw new Error("No open uk_retail account found for this user.");
    return account;
  }

  getBalance(accountId: string): Promise<Balance> {
    return this.request("GET", "/balance", { query: { account_id: accountId } });
  }

  async listPots(currentAccountId: string): Promise<Pot[]> {
    const res = await this.request<{ pots: Pot[] }>("GET", "/pots", {
      query: { current_account_id: currentAccountId },
    });
    return res.pots;
  }

  /** Move money from an account into a pot. `dedupeId` makes retries safe; defaults to a random UUID. */
  async depositIntoPot(potId: string, sourceAccountId: string, amount: number, dedupeId: string = randomUUID()): Promise<Pot> {
    assertPositiveInteger(amount);
    return this.request("PUT", `/pots/${encodeURIComponent(potId)}/deposit`, {
      form: { source_account_id: sourceAccountId, amount, dedupe_id: dedupeId },
    });
  }

  async withdrawFromPot(potId: string, destinationAccountId: string, amount: number, dedupeId: string = randomUUID()): Promise<Pot> {
    assertPositiveInteger(amount);
    return this.request("PUT", `/pots/${encodeURIComponent(potId)}/withdraw`, {
      form: { destination_account_id: destinationAccountId, amount, dedupe_id: dedupeId },
    });
  }

  // ---- Transactions ------------------------------------------------------

  async getTransaction(transactionId: string, expandMerchant = true): Promise<Transaction> {
    const res = await this.request<{ transaction: Transaction }>(
      "GET",
      `/transactions/${encodeURIComponent(transactionId)}`,
      { query: { "expand[]": expandMerchant ? "merchant" : undefined } },
    );
    return res.transaction;
  }

  /**
   * Note: after the first 5 minutes of a token's life, Monzo only returns the last 90 days
   * of transactions (Strong Customer Authentication).
   */
  async listTransactions(accountId: string, opts: ListTransactionsOptions = {}): Promise<Transaction[]> {
    const res = await this.request<{ transactions: Transaction[] }>("GET", "/transactions", {
      query: {
        account_id: accountId,
        since: opts.since,
        before: opts.before,
        limit: opts.limit,
        "expand[]": opts.expandMerchant ? "merchant" : undefined,
      },
    });
    return res.transactions;
  }

  /** Set metadata keys on a transaction. Pass an empty string to delete a key. */
  async annotateTransaction(transactionId: string, metadata: Record<string, string>): Promise<Transaction> {
    const form: Record<string, string> = {};
    for (const [k, v] of Object.entries(metadata)) form[`metadata[${k}]`] = v;
    const res = await this.request<{ transaction: Transaction }>(
      "PATCH",
      `/transactions/${encodeURIComponent(transactionId)}`,
      { form },
    );
    return res.transaction;
  }

  // ---- Feed --------------------------------------------------------------

  /** Insert a "basic" item into the user's Monzo feed. */
  async createFeedItem(input: CreateFeedItemInput): Promise<void> {
    const { params } = input;
    await this.request("POST", "/feed", {
      form: {
        account_id: input.account_id,
        type: "basic",
        url: input.url,
        "params[title]": params.title,
        "params[image_url]": params.image_url,
        "params[body]": params.body,
        "params[background_color]": params.background_color,
        "params[title_color]": params.title_color,
        "params[body_color]": params.body_color,
      },
    });
  }

  // ---- Webhooks ----------------------------------------------------------

  async registerWebhook(accountId: string, url: string): Promise<Webhook> {
    const res = await this.request<{ webhook: Webhook }>("POST", "/webhooks", {
      form: { account_id: accountId, url },
    });
    return res.webhook;
  }

  async listWebhooks(accountId: string): Promise<Webhook[]> {
    const res = await this.request<{ webhooks: Webhook[] }>("GET", "/webhooks", {
      query: { account_id: accountId },
    });
    return res.webhooks;
  }

  async deleteWebhook(webhookId: string): Promise<void> {
    await this.request("DELETE", `/webhooks/${encodeURIComponent(webhookId)}`);
  }

  /**
   * Make sure exactly one webhook with `url` is registered on the account. Existing duplicates
   * are removed. Returns the registration and whether it was newly created.
   */
  async ensureWebhook(accountId: string, url: string): Promise<{ webhook: Webhook; created: boolean }> {
    const matching = (await this.listWebhooks(accountId)).filter((w) => w.url === url);
    const [keep, ...dupes] = matching;
    for (const d of dupes) await this.deleteWebhook(d.id);
    if (keep) return { webhook: keep, created: false };
    return { webhook: await this.registerWebhook(accountId, url), created: true };
  }

  // ---- Attachments -------------------------------------------------------

  /** Step 1 of attaching an image: get a URL to PUT the file to, and the file_url to register. */
  uploadAttachment(fileName: string, fileType: string, contentLength: number) {
    return this.request<{ file_url: string; upload_url: string }>("POST", "/attachment/upload", {
      form: { file_name: fileName, file_type: fileType, content_length: contentLength },
    });
  }

  /** Step 2: attach an uploaded (or any publicly reachable) image to a transaction. */
  async registerAttachment(transactionId: string, fileUrl: string, fileType: string): Promise<Attachment> {
    const res = await this.request<{ attachment: Attachment }>("POST", "/attachment/register", {
      form: { external_id: transactionId, file_url: fileUrl, file_type: fileType },
    });
    return res.attachment;
  }

  async deregisterAttachment(attachmentId: string): Promise<void> {
    await this.request("POST", "/attachment/deregister", { form: { id: attachmentId } });
  }

  // ---- Receipts ----------------------------------------------------------

  async putReceipt(receipt: Receipt): Promise<void> {
    await this.request("PUT", "/transaction-receipts", { json: receipt });
  }

  async getReceipt(externalId: string): Promise<Receipt> {
    const res = await this.request<{ receipt: Receipt }>("GET", "/transaction-receipts", {
      query: { external_id: externalId },
    });
    return res.receipt;
  }

  async deleteReceipt(externalId: string): Promise<void> {
    await this.request("DELETE", "/transaction-receipts", { query: { external_id: externalId } });
  }

  // ---- Plumbing ----------------------------------------------------------

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    let tokens = await this.getValidTokens();
    let res = await this.send(method, path, options, tokens.access_token);

    // The token may have been revoked or expired early: try one refresh.
    if (res.status === 401 && tokens.refresh_token && this.opts.oauth) {
      tokens = await this.refresh(tokens);
      res = await this.send(method, path, options, tokens.access_token);
    }

    const text = await res.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!res.ok) throw new MonzoApiError(res.status, body as never, method, path);
    return (body ?? {}) as T;
  }

  private send(method: string, path: string, options: RequestOptions, accessToken: string): Promise<Response> {
    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      for (const v of Array.isArray(value) ? value : [value]) {
        if (v !== undefined && v !== null) url.searchParams.append(key, String(v));
      }
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
    let body: string | URLSearchParams | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(options.form)) {
        if (v !== undefined && v !== null) form.append(k, String(v));
      }
      body = form;
    }
    return this.fetchImpl(url, { method, headers, body });
  }

  private async getValidTokens(): Promise<TokenSet> {
    const tokens = await this.opts.tokenStore.load();
    if (!tokens) throw new NotAuthenticatedError();
    if (Date.now() < tokens.expires_at - this.refreshSkewMs) return tokens;
    if (!tokens.refresh_token || !this.opts.oauth) {
      throw new NotAuthenticatedError(
        "Monzo access token has expired and cannot be refreshed. Connect Monzo again from Settings in the web interface (or run `npm run cli -- login`).",
      );
    }
    return this.refresh(tokens);
  }

  /** Refresh tokens are single use, so concurrent callers share one in-flight refresh. */
  private refresh(current: TokenSet): Promise<TokenSet> {
    this.refreshing ??= (async () => {
      try {
        // Another process may already have rotated the token.
        const latest = (await this.opts.tokenStore.load()) ?? current;
        if (latest.access_token !== current.access_token && Date.now() < latest.expires_at - this.refreshSkewMs) {
          return latest;
        }
        const next = await refreshAccessToken(this.opts.oauth!, latest.refresh_token ?? current.refresh_token!);
        await this.opts.tokenStore.save(next);
        return next;
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }
}

function assertPositiveInteger(amount: number) {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new RangeError(`Amount must be a positive integer in minor units (pence), got ${amount}`);
  }
}
