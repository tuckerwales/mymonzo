import { randomBytes } from "node:crypto";
import { MonzoApiError } from "./errors.js";
import type { OAuthTokenResponse, TokenSet } from "./types.js";

export const MONZO_AUTH_URL = "https://auth.monzo.com/";
export const MONZO_API_URL = "https://api.monzo.com";

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  apiBaseUrl?: string;
  authBaseUrl?: string;
  fetch?: typeof fetch;
}

export function generateState(): string {
  return randomBytes(24).toString("base64url");
}

/** URL to send the user to so they can log in to Monzo and authorise this client. */
export function buildAuthorizationUrl(config: OAuthClientConfig, state: string): string {
  const url = new URL(config.authBaseUrl ?? MONZO_AUTH_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  return url.toString();
}

export function toTokenSet(res: OAuthTokenResponse, now = Date.now()): TokenSet {
  return {
    access_token: res.access_token,
    refresh_token: res.refresh_token,
    token_type: res.token_type,
    user_id: res.user_id,
    client_id: res.client_id,
    expires_at: now + res.expires_in * 1000,
  };
}

async function postToken(config: OAuthClientConfig, form: Record<string, string>): Promise<TokenSet> {
  const doFetch = config.fetch ?? fetch;
  const path = "/oauth2/token";
  const res = await doFetch(`${config.apiBaseUrl ?? MONZO_API_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      ...form,
    }),
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!res.ok) throw new MonzoApiError(res.status, body as never, "POST", path);
  return toTokenSet(body as OAuthTokenResponse);
}

/** Exchange the authorization code from the redirect for an access (and refresh) token. */
export function exchangeAuthorizationCode(config: OAuthClientConfig, code: string): Promise<TokenSet> {
  return postToken(config, {
    grant_type: "authorization_code",
    redirect_uri: config.redirectUri,
    code,
  });
}

/**
 * Use a refresh token to get a new access token. Refresh tokens are single use:
 * the returned TokenSet contains the replacement refresh token, which must be persisted.
 * Only confidential clients receive refresh tokens.
 */
export function refreshAccessToken(config: OAuthClientConfig, refreshToken: string): Promise<TokenSet> {
  return postToken(config, { grant_type: "refresh_token", refresh_token: refreshToken });
}
