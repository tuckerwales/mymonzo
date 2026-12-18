import { createHash, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AppConfig } from "./config.js";
import { deriveSessionSecret, safeEqual } from "./web/auth.js";

/**
 * Settings chosen in the setup wizard, kept in a JSON file next to the tokens (owner-only permissions).
 * Environment variables always win: a value set there is used as-is and can't be changed from the browser.
 */
export interface StoredSettings {
  monzo_client_id?: string;
  monzo_client_secret?: string;
  /** scrypt hash of the web password. */
  web_password_hash?: string;
  /** Generated on first start when WEBHOOK_SECRET is not set. */
  webhook_secret?: string;
  /** Bearer tokens for the MCP endpoint, made from the Settings page (one per client). */
  agent_tokens?: StoredAgentToken[];
  /** The single token older versions kept in plain text. Moved into `agent_tokens` on start. */
  agent_api_token?: string;
}

/** An MCP token as saved: only its SHA-256 hash is kept, so the file can't be used to connect. */
export interface StoredAgentToken {
  id: string;
  name: string;
  /** sha256 of the token, hex. */
  hash: string;
  /** The last few characters, to tell tokens apart. */
  hint: string;
  created_at: string;
  last_used_at?: string;
}

/** An MCP token as shown in Settings. */
export interface AgentTokenInfo {
  id: string;
  name: string;
  hint: string;
  created_at: string | null;
  last_used_at: string | null;
  /** Set by AGENT_API_TOKEN on the server: can't be revoked from the browser. */
  from_env: boolean;
}

export const ENV_AGENT_TOKEN_ID = "env";
const MAX_AGENT_TOKENS = 50;
const MAX_TOKEN_NAME = 60;
/** How often a token's "last used" time is written to disk, at most. */
const LAST_USED_WRITE_MS = 60 * 60_000;

function hashAgentToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class SettingsFile {
  constructor(readonly path: string) {}

  async load(): Promise<StoredSettings> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as StoredSettings;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
  }

  async save(settings: StoredSettings): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

/** Keeps settings in memory only (tests). */
export class MemorySettingsFile extends SettingsFile {
  constructor(public settings: StoredSettings = {}) {
    super("(memory)");
  }
  override async load() {
    return { ...this.settings };
  }
  override async save(settings: StoredSettings) {
    this.settings = { ...settings };
  }
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64url")}$${(await scryptAsync(password, salt)).toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await scryptAsync(password, Buffer.from(salt, "base64url"));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A one-time code for claiming a fresh install, e.g. "K7QF-M2XP-9HWD". Printed in the server logs. */
export function generateSetupCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I
  const chars = Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]);
  return [0, 4, 8].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

export const MIN_PASSWORD_LENGTH = 10;
const CLIENT_ID_RE = /^oauth2client_[A-Za-z0-9]+$/;

export class SettingsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/**
 * The instance's runtime settings: environment variables first, then what the setup wizard saved.
 * Values it resolves are written into `config` (Monzo client, webhook secret, agent token), and
 * updated there in place when changed from the browser, so everything holding `config` sees them.
 */
export class InstanceSettings {
  /** Which settings come from environment variables (and so can't be changed in the browser). */
  readonly fromEnv: { monzoClient: boolean; password: boolean; agentToken: boolean; webhookSecret: boolean };
  /** Required to choose the first password. Only set while no password exists. */
  private setupCode: string | undefined;

  private constructor(
    private readonly config: AppConfig,
    private readonly file: SettingsFile,
    private stored: StoredSettings,
  ) {
    this.fromEnv = {
      monzoClient: Boolean(config.oauth.clientId || config.oauth.clientSecret),
      password: Boolean(config.webPassword),
      agentToken: Boolean(config.agentApiToken),
      webhookSecret: Boolean(config.webhookSecret),
    };
    if (!this.fromEnv.monzoClient) {
      config.oauth.clientId = stored.monzo_client_id ?? "";
      config.oauth.clientSecret = stored.monzo_client_secret ?? "";
    }
    if (!this.fromEnv.webhookSecret) config.webhookSecret = stored.webhook_secret;
    if (this.needsPassword) this.setupCode = generateSetupCode();
  }

  /**
   * Load saved settings into `config`. With `generate`, also create and save a webhook secret
   * if there is none, so a fresh install needs no secrets in its environment.
   */
  static async open(config: AppConfig, file: SettingsFile, opts: { generate?: boolean } = {}): Promise<InstanceSettings> {
    const settings = new InstanceSettings(config, file, await file.load());
    await settings.migrateAgentToken();
    if (opts.generate && !config.webhookSecret) {
      // Hex: safe in URLs and easy to copy.
      await settings.update({ webhook_secret: randomBytes(32).toString("hex") });
      config.webhookSecret = settings.stored.webhook_secret;
    }
    return settings;
  }

  /** Writes run one at a time, so a background write (a token's "last used") can't undo another. */
  private writes: Promise<unknown> = Promise.resolve();

  /** Save a change. `patch` may be a function of the current settings, read when the write runs. */
  private update(patch: Partial<StoredSettings> | ((current: StoredSettings) => Partial<StoredSettings>)): Promise<void> {
    const run = async () => {
      const current = await this.file.load();
      const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
      for (const key of Object.keys(next) as (keyof StoredSettings)[]) if (next[key] === undefined) delete next[key];
      await this.file.save(next);
      this.stored = next;
    };
    const result = this.writes.then(run, run);
    this.writes = result.catch(() => {});
    return result;
  }

  get needsPassword(): boolean {
    return !this.fromEnv.password && !this.stored.web_password_hash;
  }

  get hasMonzoClient(): boolean {
    return Boolean(this.config.oauth.clientId && this.config.oauth.clientSecret);
  }

  /** The code to print in the logs while the install is unclaimed. */
  get pendingSetupCode(): string | undefined {
    return this.needsPassword ? this.setupCode : undefined;
  }

  checkSetupCode(code: string): boolean {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    return Boolean(this.pendingSetupCode) && safeEqual(normalized, this.pendingSetupCode!.replace(/-/g, ""));
  }

  async checkPassword(password: string): Promise<boolean> {
    if (this.config.webPassword) return safeEqual(password, this.config.webPassword);
    if (this.stored.web_password_hash) return verifyPassword(password, this.stored.web_password_hash);
    return false;
  }

  /** Choose or change the web password. Changing it signs every browser out. */
  async setPassword(password: string): Promise<void> {
    if (this.fromEnv.password) throw new SettingsError("The password is set by WEB_PASSWORD on the server.", 409);
    if (password.length < MIN_PASSWORD_LENGTH) throw new SettingsError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
    await this.update({ web_password_hash: await hashPassword(password) });
    this.setupCode = undefined;
  }

  /** HMAC key for session cookies. Changes with the password, so a new password logs everyone out. */
  sessionSecret(): string {
    if (this.config.sessionSecret) return this.config.sessionSecret;
    return deriveSessionSecret(this.config.webPassword ?? this.stored.web_password_hash ?? "", this.config.webhookSecret);
  }

  /** Save the Monzo API client. Returns whether it is a different client from before. */
  async setMonzoClient(clientId: string, clientSecret: string): Promise<boolean> {
    if (this.fromEnv.monzoClient) throw new SettingsError("The Monzo client is set by MONZO_CLIENT_ID and MONZO_CLIENT_SECRET on the server.", 409);
    const id = clientId.trim();
    const secret = clientSecret.trim();
    if (!CLIENT_ID_RE.test(id)) throw new SettingsError("The client ID starts with oauth2client_ and has no spaces.");
    if (!secret || /\s/.test(secret)) throw new SettingsError("Paste the client secret exactly as shown, with no spaces.");
    const changed = id !== this.config.oauth.clientId;
    await this.update({ monzo_client_id: id, monzo_client_secret: secret });
    this.config.oauth.clientId = id;
    this.config.oauth.clientSecret = secret;
    return changed;
  }

  /** Move a plain-text token saved by an older version into the list, hashed, so clients using it keep working. */
  private async migrateAgentToken() {
    const legacy = this.stored.agent_api_token;
    if (!legacy) return;
    const tokens = this.stored.agent_tokens ?? [];
    const hash = hashAgentToken(legacy);
    const next = tokens.some((t) => t.hash === hash)
      ? tokens
      : [...tokens, { id: randomUUID(), name: "Agent", hash, hint: legacy.slice(-4), created_at: new Date().toISOString() }];
    await this.update({ agent_tokens: next, agent_api_token: undefined });
  }

  /** Whether any token can reach the MCP endpoint. With none, the endpoint does not exist. */
  get agentEnabled(): boolean {
    return Boolean(this.config.agentApiToken) || (this.stored.agent_tokens?.length ?? 0) > 0;
  }

  /** Every token that can reach the MCP endpoint, oldest first, without the secrets. */
  listAgentTokens(): AgentTokenInfo[] {
    const env: AgentTokenInfo[] = this.config.agentApiToken
      ? [{ id: ENV_AGENT_TOKEN_ID, name: "AGENT_API_TOKEN", hint: this.config.agentApiToken.slice(-4), created_at: null, last_used_at: null, from_env: true }]
      : [];
    return env.concat((this.stored.agent_tokens ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      hint: t.hint,
      created_at: t.created_at,
      last_used_at: t.last_used_at ?? null,
      from_env: false,
    })));
  }

  /** Make a new MCP token for one client. The token itself is returned once and never stored. */
  async createAgentToken(name: string): Promise<{ token: string; info: AgentTokenInfo }> {
    const tokens = this.stored.agent_tokens ?? [];
    if (tokens.length >= MAX_AGENT_TOKENS) throw new SettingsError(`You can have at most ${MAX_AGENT_TOKENS} tokens. Revoke one first.`);
    const label = name.trim().replace(/\s+/g, " ") || `Agent ${tokens.length + 1}`;
    if (label.length > MAX_TOKEN_NAME) throw new SettingsError(`Keep the name under ${MAX_TOKEN_NAME} characters.`);
    const token = `mm_${randomBytes(32).toString("base64url")}`;
    const stored: StoredAgentToken = { id: randomUUID(), name: label, hash: hashAgentToken(token), hint: token.slice(-4), created_at: new Date().toISOString() };
    await this.update((current) => ({ agent_tokens: [...(current.agent_tokens ?? []), stored] }));
    return { token, info: this.listAgentTokens().find((t) => t.id === stored.id)! };
  }

  /** Revoke one token: the client using it stops working at once. Returns whether it existed. */
  async revokeAgentToken(id: string): Promise<boolean> {
    if (id === ENV_AGENT_TOKEN_ID && this.config.agentApiToken) {
      throw new SettingsError("This token is set by AGENT_API_TOKEN on the server.", 409);
    }
    let found = false;
    await this.update((current) => {
      const tokens = current.agent_tokens ?? [];
      const next = tokens.filter((t) => t.id !== id);
      found = next.length < tokens.length;
      return { agent_tokens: next.length ? next : undefined };
    });
    return found;
  }

  /** Revoke every token made in the browser (one set by AGENT_API_TOKEN stays). */
  async revokeAllAgentTokens(): Promise<void> {
    await this.update({ agent_tokens: undefined });
  }

  /**
   * Check a token sent to the MCP endpoint. Returns the matching token's id, or undefined.
   * Records when each token was last used (written to disk at most once an hour per token).
   */
  verifyAgentToken(given: string): string | undefined {
    if (!given) return undefined;
    if (this.config.agentApiToken && safeEqual(given, this.config.agentApiToken)) return ENV_AGENT_TOKEN_ID;
    const hash = Buffer.from(hashAgentToken(given), "hex");
    const match = (this.stored.agent_tokens ?? []).find((t) => {
      const expected = Buffer.from(t.hash, "hex");
      return expected.length === hash.length && timingSafeEqual(expected, hash);
    });
    if (!match) return undefined;
    const now = Date.now();
    if (!match.last_used_at || now - Date.parse(match.last_used_at) >= LAST_USED_WRITE_MS) {
      const at = new Date(now).toISOString();
      match.last_used_at = at; // in memory at once, so requests in the meantime don't write again
      void this.update((current) => current.agent_tokens?.some((t) => t.id === match.id)
        ? { agent_tokens: current.agent_tokens.map((t) => (t.id === match.id ? { ...t, last_used_at: at } : t)) }
        : {}).catch(() => {});
    }
    return match.id;
  }
}
