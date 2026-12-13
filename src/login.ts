import { createServer } from "node:http";
import { buildAuthorizationUrl, exchangeAuthorizationCode, generateState, type OAuthClientConfig } from "./monzo/oauth.js";
import type { TokenSet } from "./monzo/types.js";

const page = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;line-height:1.5">` +
  `<h1>${title}</h1><p>${body}</p></body>`;

/**
 * Run the OAuth authorization code flow from the terminal: listen on the redirect URI
 * (which must be on localhost), print the Monzo login URL, and resolve with tokens once
 * the user clicks the magic link in their email.
 */
export async function interactiveLogin(
  config: OAuthClientConfig,
  opts: { onUrl: (url: string) => void; timeoutMs?: number },
): Promise<TokenSet> {
  const redirect = new URL(config.redirectUri);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname)) {
    throw new Error(`MONZO_REDIRECT_URI must point at localhost for CLI login, got ${config.redirectUri}`);
  }
  const state = generateState();
  const port = Number(redirect.port || (redirect.protocol === "https:" ? 443 : 80));

  return new Promise<TokenSet>((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Timed out waiting for Monzo login.")), opts.timeoutMs ?? 10 * 60_000);
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", config.redirectUri);
      if (url.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      const reply = (status: number, title: string, body: string) =>
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(page(title, body));

      if (url.searchParams.get("state") !== state) {
        reply(400, "Login failed", "The state parameter did not match. Start the login again.");
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      if (error || !code) {
        reply(400, "Login failed", `Monzo returned: ${error ?? "no code"}`);
        finish(new Error(`Monzo authorization failed: ${error ?? "no code"}`));
        return;
      }
      try {
        const tokens = await exchangeAuthorizationCode(config, code);
        reply(200, "Almost there", "Now open the Monzo app and approve access for this client. You can close this tab.");
        finish(undefined, tokens);
      } catch (err) {
        reply(500, "Login failed", "Could not exchange the authorization code. Check the terminal.");
        finish(err as Error);
      }
    });

    function finish(err?: Error, tokens?: TokenSet) {
      clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else resolve(tokens!);
    }

    server.on("error", (err) => finish(err));
    server.listen(port, redirect.hostname.replace(/^\[|\]$/g, ""), () => {
      opts.onUrl(buildAuthorizationUrl(config, state));
    });
  });
}
