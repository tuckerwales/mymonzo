import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export const SESSION_COOKIE = "mm_session";
const DAY_MS = 24 * 60 * 60 * 1000;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // ignore malformed cookies
    }
  }
  return out;
}

export interface WebAuthOptions {
  /** Checks a password: the fixed WEB_PASSWORD, or the hash saved by the setup wizard. */
  checkPassword: (password: string) => boolean | Promise<boolean>;
  /**
   * HMAC key for session cookies, read on every use so it can change at runtime.
   * Changing it (or the password, when derived from it) logs everyone out.
   */
  secret: string | (() => string);
  /** Set the Secure flag (when served over HTTPS). */
  secureCookies: boolean;
  sessionTtlMs?: number;
  /** Trust X-Forwarded-For for the client address (behind a reverse proxy). */
  trustProxy?: boolean;
}

/**
 * Single-user password login. Sessions are stateless signed cookies, `<expiry>.<hmac>`,
 * so they survive restarts and need no storage.
 */
export class WebAuth {
  private readonly ttlMs: number;
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly opts: WebAuthOptions) {
    this.ttlMs = opts.sessionTtlMs ?? 30 * DAY_MS;
  }

  private sign(payload: string): string {
    const secret = typeof this.opts.secret === "function" ? this.opts.secret() : this.opts.secret;
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }

  /** Short-lived signed value, e.g. the OAuth state. */
  signValue(value: string, ttlMs: number, now = Date.now()): string {
    const payload = `${now + ttlMs}.${value}`;
    return `${payload}.${this.sign(payload)}`;
  }

  verifyValue(signed: string | undefined, now = Date.now()): string | undefined {
    if (!signed) return undefined;
    const lastDot = signed.lastIndexOf(".");
    const firstDot = signed.indexOf(".");
    if (firstDot < 1 || lastDot <= firstDot) return undefined;
    const payload = signed.slice(0, lastDot);
    if (!safeEqual(signed.slice(lastDot + 1), this.sign(payload))) return undefined;
    if (Number(payload.slice(0, firstDot)) < now) return undefined;
    return payload.slice(firstDot + 1);
  }

  issueSession(now = Date.now()): string {
    return this.signValue("session", this.ttlMs, now);
  }

  isAuthenticated(req: IncomingMessage, now = Date.now()): boolean {
    return this.verifyValue(parseCookies(req.headers.cookie)[SESSION_COOKIE], now) === "session";
  }

  cookie(name: string, value: string, maxAgeMs: number): string {
    const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
    if (this.opts.secureCookies) parts.push("Secure");
    return parts.join("; ");
  }

  sessionCookie(now = Date.now()): string {
    return this.cookie(SESSION_COOKIE, this.issueSession(now), this.ttlMs);
  }

  clearCookie(name = SESSION_COOKIE): string {
    return this.cookie(name, "", 0);
  }

  clientAddress(req: IncomingMessage): string {
    if (this.opts.trustProxy) {
      const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim();
      if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  /** Check a password, limiting each client to 10 wrong guesses per 15 minutes. */
  attemptLogin(req: IncomingMessage, password: string, now = Date.now()): Promise<"ok" | "wrong" | "locked"> {
    return this.attempt(req, () => this.opts.checkPassword(password), now);
  }

  /** Run a secret check (password, setup code) under the same per-client limit of 10 wrong guesses per 15 minutes. */
  async attempt(req: IncomingMessage, check: () => boolean | Promise<boolean>, now = Date.now()): Promise<"ok" | "wrong" | "locked"> {
    const ip = this.clientAddress(req);
    let entry = this.failures.get(ip);
    if (entry && entry.resetAt < now) {
      this.failures.delete(ip);
      entry = undefined;
    }
    if (entry && entry.count >= 10) return "locked";
    if (await check()) {
      this.failures.delete(ip);
      return "ok";
    }
    entry = this.failures.get(ip);
    if (entry) entry.count++;
    else this.failures.set(ip, { count: 1, resetAt: now + 15 * 60_000 });
    if (this.failures.size > 10_000) this.failures.clear();
    return "wrong";
  }
}

/**
 * Derive a session key when SESSION_SECRET is not set, from the password (or its stored hash)
 * and the webhook secret, so changing the password logs everyone out.
 */
export function deriveSessionSecret(password: string, webhookSecret: string | undefined): string {
  return createHash("sha256").update(`mymonzo-session\0${password}\0${webhookSecret ?? ""}`).digest("base64url");
}
