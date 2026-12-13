import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { WebhookDispatcher } from "../handlers/dispatcher.js";
import type { Logger } from "../handlers/types.js";
import type { MonzoClient } from "../monzo/client.js";
import { MonzoApiError } from "../monzo/errors.js";
import type { WebhookEvent } from "../monzo/types.js";

const MAX_BODY_BYTES = 1024 * 1024;
const WEBHOOK_PREFIX = "/webhooks/monzo/";

export interface WebhookServerOptions {
  dispatcher: WebhookDispatcher;
  /** Secret that must appear as the last path segment: POST /webhooks/monzo/<secret>. */
  webhookSecret: string;
  log: Logger;
  /**
   * Monzo does not sign webhooks. If set, each event is checked (and enriched) by fetching
   * the transaction from the API before handlers see it, so forged payloads are dropped.
   */
  verify?: (event: WebhookEvent) => Promise<WebhookEvent | undefined>;
  /**
   * Extra routes (web UI, API, MCP), tried in order for any request that is not a webhook.
   * A route returns true when it handled the request.
   */
  routes?: RouteHandler[];
}

export type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> | boolean;

/** Re-fetch transactions from the API so handlers only ever see genuine, merchant-expanded data. */
export function verifyViaApi(monzo: MonzoClient) {
  return async (event: WebhookEvent): Promise<WebhookEvent | undefined> => {
    if (event.type !== "transaction.created") return event;
    const id = (event.data as { id?: unknown } | null)?.id;
    if (typeof id !== "string") return undefined;
    try {
      return { type: event.type, data: await monzo.getTransaction(id, true) };
    } catch (err) {
      if (err instanceof MonzoApiError && (err.status === 404 || err.status === 400)) return undefined;
      throw err;
    }
  };
}

function secretMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function send(res: ServerResponse, status: number, body: unknown) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * HTTP server that receives Monzo webhooks. It acknowledges each delivery immediately with 200
 * and processes the event in the background, so slow handlers never cause Monzo to retry.
 */
export function createWebhookServer(opts: WebhookServerOptions): Server & { idle(): Promise<void> } {
  const inFlight = new Set<Promise<void>>();

  const process = async (event: WebhookEvent) => {
    let verified: WebhookEvent | undefined = event;
    if (opts.verify) {
      verified = await opts.verify(event);
      if (!verified) {
        opts.log.warn("dropping webhook that failed verification", { type: event.type });
        return;
      }
    }
    const result = await opts.dispatcher.dispatch(verified);
    if (result.status !== "handled") opts.log.info(`webhook ${result.status}`, { type: event.type });
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true });

    if (!url.pathname.startsWith(WEBHOOK_PREFIX)) {
      try {
        for (const route of opts.routes ?? []) if (await route(req, res, url)) return;
      } catch (err) {
        opts.log.error("request failed", { path: url.pathname, error: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) return send(res, 500, { error: "Internal error" });
        res.end();
        return;
      }
      return send(res, 404, "Not found");
    }
    const given = decodeURIComponent(url.pathname.slice(WEBHOOK_PREFIX.length));
    if (!secretMatches(given, opts.webhookSecret)) return send(res, 404, "Not found");
    if (req.method !== "POST") return send(res, 405, "Method not allowed");

    let event: WebhookEvent;
    try {
      const parsed = JSON.parse(await readBody(req)) as unknown;
      if (!parsed || typeof parsed !== "object" || typeof (parsed as WebhookEvent).type !== "string") {
        return send(res, 400, { error: "Expected a JSON object with a string `type`" });
      }
      event = parsed as WebhookEvent;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400;
      return send(res, status, { error: status === 413 ? "Payload too large" : "Invalid JSON" });
    }

    send(res, 200, { received: true });

    const job = process(event)
      .catch((err) => opts.log.error("webhook processing failed", { error: err instanceof Error ? err.message : String(err) }))
      .finally(() => inFlight.delete(job));
    inFlight.add(job);
  });

  return Object.assign(server, {
    /** Resolves when all background processing has finished (useful for tests and shutdown). */
    async idle() {
      while (inFlight.size) await Promise.all([...inFlight]);
    },
  });
}
