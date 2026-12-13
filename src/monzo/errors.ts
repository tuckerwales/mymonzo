import type { MonzoErrorBody } from "./types.js";

export class MonzoApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: MonzoErrorBody | string | undefined;

  constructor(status: number, body: MonzoErrorBody | string | undefined, method: string, path: string) {
    const detail =
      typeof body === "object" && body !== null
        ? [body.code, body.message].filter(Boolean).join(": ")
        : (body ?? "");
    super(`Monzo API ${method} ${path} failed with ${status}${detail ? ` (${detail})` : ""}`);
    this.name = "MonzoApiError";
    this.status = status;
    this.code = typeof body === "object" && body !== null ? body.code : undefined;
    this.body = body;
  }

  /** The access token is valid but the user has not yet approved access in the Monzo app. */
  get needsAppApproval(): boolean {
    return this.status === 403 && (this.code?.startsWith("forbidden.insufficient_permissions") ?? false);
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

export class NotAuthenticatedError extends Error {
  constructor(message = "Not connected to Monzo yet. Connect it from the web interface (or run `npm run cli -- login`).") {
    super(message);
    this.name = "NotAuthenticatedError";
  }
}
