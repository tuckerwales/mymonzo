import pg from "pg";

// Return int8 (bigint) and numeric as JS numbers. Amounts are pence, so they are well within 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export interface PoolOptions {
  /** Every transaction on these connections is read-only unless it says otherwise. */
  readOnly?: boolean;
  max?: number;
  applicationName?: string;
}

export function createPool(connectionString: string, opts: PoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 5,
    application_name: opts.applicationName ?? "mymonzo",
    options: opts.readOnly ? "-c default_transaction_read_only=on" : undefined,
  });
  // An idle client erroring (e.g. the server restarted) must not crash the process.
  pool.on("error", () => {});
  return pool;
}
