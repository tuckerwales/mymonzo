import { randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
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
  /** Bearer token for the MCP endpoint, generated from the Settings page. */
  agent_api_token?: string;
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
    if (!this.fromEnv.agentToken) config.agentApiToken = stored.agent_api_token;
    if (!this.fromEnv.webhookSecret) config.webhookSecret = stored.webhook_secret;
    if (this.needsPassword) this.setupCode = generateSetupCode();
  }

  /**
   * Load saved settings into `config`. With `generate`, also create and save a webhook secret
   * if there is none, so a fresh install needs no secrets in its environment.
   */
  static async open(config: AppConfig, file: SettingsFile, opts: { generate?: boolean } = {}): Promise<InstanceSettings> {
    const settings = new InstanceSettings(config, file, await file.load());
    if (opts.generate && !config.webhookSecret) {
      // Hex: safe in URLs and easy to copy.
      await settings.update({ webhook_secret: randomBytes(32).toString("hex") });
      config.webhookSecret = settings.stored.webhook_secret;
    }
    return settings;
  }

  private async update(patch: Partial<StoredSettings>) {
    const next = { ...(await this.file.load()), ...patch };
    for (const key of Object.keys(next) as (keyof StoredSettings)[]) if (next[key] === undefined) delete next[key];
    await this.file.save(next);
    this.stored = next;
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

  /** Create a new MCP bearer token (replacing any old one), or remove it to disable the endpoint. */
  async setAgentToken(enabled: boolean): Promise<string | undefined> {
    if (this.fromEnv.agentToken) throw new SettingsError("The agent token is set by AGENT_API_TOKEN on the server.", 409);
    const token = enabled ? `mm_${randomBytes(32).toString("base64url")}` : undefined;
    await this.update({ agent_api_token: token });
    this.config.agentApiToken = token;
    return token;
  }
}
