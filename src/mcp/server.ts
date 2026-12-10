import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentTools } from "./tools.js";

const INSTRUCTIONS = `Read-only access to the user's Monzo bank transactions, stored in Postgres and updated in real time.
Amounts: the "amount" columns are integers in pence, negative = money out. "amount_major" and the summary tools are in pounds.
Start with search_transactions / spending_summary / account_overview. For anything else, call describe_database once,
then run_sql against the transactions_enriched view (is_spend excludes declines and pot transfers; local_date is the UK date).
Accounts: the user may have a personal and a joint account (account_overview lists them; account_name says which).
Tools cover all accounts unless you pass account_id. Money moved between the user's own accounts has
is_internal_transfer = true and is excluded from spending (is_spend), so combined totals don't count it twice.
Use wait_for_transactions to react to new payments as they happen.`;

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const isoDate = z.string().describe("RFC 3339 timestamp or YYYY-MM-DD");

export function createMcpServer(tools: AgentTools): McpServer {
  const server = new McpServer({ name: "mymonzo", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "describe_database",
    {
      description: "List the tables and views (with column types and documentation) available to run_sql.",
      annotations: { readOnlyHint: true },
    },
    async () => json(await tools.describeDatabase()),
  );

  server.registerTool(
    "run_sql",
    {
      description:
        "Run one read-only PostgreSQL statement (SELECT / WITH) and return the rows as JSON. " +
        "Prefer the transactions_enriched view. Times are timestamptz; use local_date for UK calendar days.",
      inputSchema: {
        sql: z.string().describe("A single SQL statement"),
        max_rows: z.number().int().min(1).max(500).optional().describe("Default 200"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ sql, max_rows }) => json(await tools.runSql(sql, max_rows)),
  );

  server.registerTool(
    "search_transactions",
    {
      description: "Find transactions, newest first. Amounts in the result are in pounds (amount_major; negative = out). Pot transfers are excluded unless asked for.",
      inputSchema: {
        text: z.string().optional().describe("Case-insensitive match on merchant, payee, description or notes"),
        category: z.string().optional().describe("Monzo category, e.g. groceries, eating_out, transport, bills"),
        from: isoDate.optional().describe("Inclusive start"),
        to: isoDate.optional().describe("Exclusive end"),
        min_amount: z.number().optional().describe("Minimum absolute amount in pounds"),
        max_amount: z.number().optional().describe("Maximum absolute amount in pounds"),
        direction: z.enum(["in", "out"]).optional(),
        status: z.enum(["pending", "settled", "declined"]).optional(),
        include_pot_transfers: z.boolean().optional(),
        account_id: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Default 50"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => json(await tools.searchTransactions(args)),
  );

  server.registerTool(
    "spending_summary",
    {
      description: "Total spending in pounds (money out, excluding declines, pot transfers and transfers between the user's own accounts) grouped by category, merchant, day, week or month. All accounts unless account_id is given.",
      inputSchema: {
        group_by: z.enum(["category", "merchant", "day", "week", "month"]),
        from: isoDate.optional().describe("Inclusive start"),
        to: isoDate.optional().describe("Exclusive end"),
        account_id: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Default 100"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => json(await tools.spendingSummary(args)),
  );

  server.registerTool(
    "account_overview",
    {
      description: "Accounts, latest balances, pots, how much transaction history is stored and when it was last synced.",
      annotations: { readOnlyHint: true },
    },
    async () => json(await tools.accountOverview()),
  );

  server.registerTool(
    "wait_for_transactions",
    {
      description:
        "Wait for new or changed transactions to arrive in real time, then return them. " +
        "Returns an empty list if nothing happens before the timeout.",
      inputSchema: {
        timeout_seconds: z.number().int().min(1).max(600).optional().describe("Default 60"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timeout_seconds }) => json({ events: await tools.waitForTransactions((timeout_seconds ?? 60) * 1000) }),
  );

  return server;
}
