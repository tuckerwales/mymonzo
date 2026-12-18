import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "../mcp/server.js";
import type { AgentTools } from "../mcp/tools.js";
import { readBody, send, type RouteHandler } from "../server/webhookServer.js";

export const MCP_PATH = "/mcp";

/**
 * The agent tools over MCP's Streamable HTTP transport, so agents anywhere can use the database.
 * Stateless: each request gets its own server. Requires `Authorization: Bearer <token>`, or the
 * token in `X-API-Key` for clients that keep Authorization for themselves (Claude's custom
 * connectors, which reserve it for OAuth).
 * Any of several tokens works (one per client), checked per request, so tokens can be made and
 * revoked from the Settings page; with no tokens the endpoint does not exist.
 */
export interface McpAccess {
  /** Whether any token exists. */
  readonly agentEnabled: boolean;
  /** The id of the token that matches, or undefined. */
  verifyAgentToken(token: string): string | undefined;
}

export function createMcpRoute(tools: () => AgentTools, access: McpAccess): RouteHandler {
  return async (req, res, url) => {
    if (url.pathname !== MCP_PATH) return false;
    if (!access.agentEnabled) return false;
    const header = String(req.headers.authorization ?? "");
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const apiKey = String(req.headers["x-api-key"] ?? "").trim();
    if (![bearer, apiKey].some((given) => given && access.verifyAgentToken(given))) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="mymonzo"');
      send(res, 401, { error: "Missing or wrong token: send it as Authorization: Bearer <token> or X-API-Key: <token>" });
      return true;
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      send(res, 405, { error: "Method not allowed" });
      return true;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
      return true;
    }
    const server = createMcpServer(tools());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return true;
  };
}
