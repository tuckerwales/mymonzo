#!/usr/bin/env node
/**
 * MCP server (stdio) that gives an agent read-only access to the transactions database.
 * stdout carries the protocol, so nothing else may be printed there.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadDotEnv } from "../config.js";
import { createPool } from "../db/pool.js";
import { createMcpServer } from "./server.js";
import { AgentTools } from "./tools.js";

loadDotEnv();
const url = process.env.AGENT_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (or AGENT_DATABASE_URL for a read-only role) in .env.");
  process.exit(1);
}

const pool = createPool(url, { readOnly: true, applicationName: "mymonzo-mcp" });
const server = createMcpServer(new AgentTools(pool));
await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await server.close().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
