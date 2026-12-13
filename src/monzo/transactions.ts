import type { Merchant, Transaction } from "./types.js";

export function isDeclined(tx: Transaction): boolean {
  return Boolean(tx.decline_reason);
}

export function isPotTransfer(tx: Transaction): boolean {
  return Boolean(tx.metadata?.pot_id) || tx.scheme === "uk_retail_pot";
}

export function isSpend(tx: Transaction): boolean {
  return tx.amount < 0 && !isDeclined(tx) && !isPotTransfer(tx);
}

export function merchantOf(tx: Transaction): Merchant | undefined {
  return tx.merchant && typeof tx.merchant === "object" ? tx.merchant : undefined;
}

/** Best human readable name for whoever the money went to / came from. */
export function counterpartyName(tx: Transaction): string {
  return merchantOf(tx)?.name || tx.counterparty?.name || tx.description || "Unknown";
}
