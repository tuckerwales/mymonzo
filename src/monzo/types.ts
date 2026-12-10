/**
 * Types for the Monzo developer API (https://docs.monzo.com).
 * Amounts are always integers in minor units (pence for GBP). Negative means money out.
 */

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  /** Unix epoch milliseconds at which the access token expires. */
  expires_at: number;
  token_type: string;
  user_id: string;
  client_id: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  client_id: string;
  expires_in: number;
  refresh_token?: string;
  token_type: string;
  user_id: string;
}

export interface WhoAmI {
  authenticated: boolean;
  client_id: string;
  user_id: string;
}

export type AccountType = "uk_retail" | "uk_retail_joint" | (string & {});

export interface Account {
  id: string;
  closed: boolean;
  created: string;
  description: string;
  type: AccountType;
  currency: string;
  country_code: string;
  owners: Array<{ user_id: string; preferred_name: string; preferred_first_name: string }>;
  account_number?: string;
  sort_code?: string;
}

export interface Balance {
  balance: number;
  total_balance: number;
  currency: string;
  spend_today: number;
}

export interface Pot {
  id: string;
  name: string;
  style: string;
  balance: number;
  currency: string;
  goal_amount?: number;
  created: string;
  updated: string;
  deleted: boolean;
}

export interface Address {
  address: string;
  city: string;
  country: string;
  latitude: number;
  longitude: number;
  postcode: string;
  region: string;
}

export interface Merchant {
  id: string;
  group_id: string;
  name: string;
  logo: string;
  emoji: string;
  category: string;
  online?: boolean;
  atm?: boolean;
  address?: Address;
  created?: string;
  metadata?: Record<string, string>;
}

export type DeclineReason =
  | "INSUFFICIENT_FUNDS"
  | "CARD_INACTIVE"
  | "CARD_BLOCKED"
  | "INVALID_CVC"
  | "OTHER"
  | (string & {});

export interface Transaction {
  id: string;
  account_id: string;
  amount: number;
  local_amount?: number;
  local_currency?: string;
  created: string;
  settled?: string;
  updated?: string;
  currency: string;
  description: string;
  /** A string id, or a full object when requested with expand[]=merchant or in webhook payloads. */
  merchant: string | Merchant | null;
  metadata: Record<string, string>;
  notes: string;
  is_load: boolean;
  category: string;
  decline_reason?: DeclineReason;
  scheme?: string;
  counterparty?: Record<string, string>;
  attachments?: Attachment[] | null;
  [key: string]: unknown;
}

export interface Attachment {
  id: string;
  user_id: string;
  external_id: string;
  file_url: string;
  file_type: string;
  created: string;
}

export interface Webhook {
  id: string;
  account_id: string;
  url: string;
}

export interface FeedItemParams {
  /** The title to display. */
  title: string;
  /** URL of the image to display. Monzo accepts animated GIFs. */
  image_url: string;
  /** Body text, displayed under the title. */
  body?: string;
  /** Hex colour, e.g. "#FCF1EE". */
  background_color?: string;
  title_color?: string;
  body_color?: string;
}

export interface CreateFeedItemInput {
  account_id: string;
  params: FeedItemParams;
  /** Optional URL to open when the feed item is tapped. */
  url?: string;
}

export interface Receipt {
  transaction_id: string;
  external_id: string;
  total: number;
  currency: string;
  items: Array<{
    description: string;
    amount: number;
    currency: string;
    quantity?: number;
    unit?: string;
    tax?: number;
    sub_items?: Array<Record<string, unknown>>;
  }>;
  taxes?: Array<Record<string, unknown>>;
  payments?: Array<Record<string, unknown>>;
  merchant?: Record<string, unknown>;
}

/** Envelope Monzo POSTs to a registered webhook URL. */
export interface WebhookEvent<T = unknown> {
  type: string;
  data: T;
}

export type TransactionCreatedEvent = WebhookEvent<Transaction> & { type: "transaction.created" };

export interface MonzoErrorBody {
  code?: string;
  message?: string;
  params?: Record<string, unknown>;
  retryable?: Record<string, unknown>;
}
