import type { TransactionRepository } from "../db/repository.js";
import type { TransactionHandler } from "./types.js";

/**
 * Writes every webhook transaction to Postgres the moment it arrives, then records the new balance.
 * The insert fires a NOTIFY on the monzo_transactions channel, so listeners see it in real time.
 */
export function persistTransaction(repo: TransactionRepository): TransactionHandler {
  return {
    name: "persist-transaction",
    async handle(tx, { monzo, log }) {
      const outcome = await repo.upsertTransaction(tx, "webhook");
      log.info("transaction stored", { id: tx.id, outcome });
      try {
        await repo.recordBalance(tx.account_id, await monzo.getBalance(tx.account_id));
      } catch (err) {
        log.warn("could not record balance", { error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}
