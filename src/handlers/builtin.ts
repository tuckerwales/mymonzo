import { formatMoney } from "../money.js";
import { counterpartyName, isDeclined, isSpend, merchantOf } from "../monzo/transactions.js";
import type { TransactionHandler } from "./types.js";

/** Logs every transaction that arrives. */
export const logTransaction: TransactionHandler = {
  name: "log-transaction",
  handle(tx, { log }) {
    log.info("transaction.created", {
      id: tx.id,
      amount: formatMoney(tx.amount, tx.currency),
      counterparty: counterpartyName(tx),
      category: tx.category,
      declined: tx.decline_reason ?? null,
    });
  },
};

/** Posts a feed item when a single spend reaches SPEND_ALERT_THRESHOLD_PENCE. */
export const spendAlert: TransactionHandler = {
  name: "spend-alert",
  async handle(tx, { monzo, config }) {
    const threshold = config.spendAlertThresholdPence;
    if (threshold <= 0 || !isSpend(tx) || -tx.amount < threshold) return;
    const merchant = merchantOf(tx);
    await monzo.createFeedItem({
      account_id: tx.account_id,
      params: {
        title: `${merchant?.emoji ? `${merchant.emoji} ` : ""}Big spend: ${formatMoney(-tx.amount, tx.currency)}`,
        body: `At ${counterpartyName(tx)}. Your alert threshold is ${formatMoney(threshold, tx.currency)}.`,
        image_url: merchant?.logo || config.feedImageUrl,
        background_color: "#FCF1EE",
        title_color: "#333333",
        body_color: "#666666",
      },
    });
  },
};

/** Posts a feed item explaining why a card payment was declined. */
export const declinedAlert: TransactionHandler = {
  name: "declined-alert",
  async handle(tx, { monzo, config }) {
    if (!isDeclined(tx)) return;
    const reason = (tx.decline_reason ?? "OTHER").toLowerCase().replaceAll("_", " ");
    await monzo.createFeedItem({
      account_id: tx.account_id,
      params: {
        title: `Declined: ${formatMoney(Math.abs(tx.amount), tx.currency)} at ${counterpartyName(tx)}`,
        body: `Reason: ${reason}.`,
        image_url: config.feedImageUrl,
        background_color: "#FFF4E5",
      },
    });
  },
};

export const defaultTransactionHandlers: TransactionHandler[] = [logTransaction, spendAlert, declinedAlert];
