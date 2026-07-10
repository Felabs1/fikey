/**
 * postMessage protocol shared between the game (via @fikey/connect) and the
 * Fikey wallet keychain (apps/wallet, a separate origin embedded as an
 * iframe). Keys never cross this boundary - only addresses, session status,
 * and payment results do.
 */

export const FIKEY_CHANNEL = "fikey";

/** Methods the game can invoke on the wallet. */
export type FikeyMethod =
  | "init"        // handshake: register the parent origin + app name
  | "connect"     // create/load wallet, return the account
  | "getAccount"  // current account or null
  | "getSession"  // current session status (resumes across reloads; no unlock)
  | "startSession" // fund (if needed) + approve + open channel
  | "pay"         // pay an invoice from the active session (no UI)
  | "cashOut"     // cooperative close, settle to the owner address
  | "disconnect";

export interface FikeyRequest {
  channel: typeof FIKEY_CHANNEL;
  kind: "request";
  id: number;
  method: FikeyMethod;
  params?: unknown;
}

export interface FikeyResponse {
  channel: typeof FIKEY_CHANNEL;
  kind: "response";
  id: number;
  result?: unknown;
  error?: string;
}

/** Wallet asks the host to show/hide the iframe overlay, or signals ready. */
export interface FikeyControl {
  channel: typeof FIKEY_CHANNEL;
  kind: "control";
  action: "ready" | "show" | "hide";
}

/** Wallet-pushed events (session updates, spend, progress). */
export interface FikeyEvent {
  channel: typeof FIKEY_CHANNEL;
  kind: "event";
  event: "account" | "session" | "progress";
  data?: unknown;
}

export type FikeyMessage = FikeyRequest | FikeyResponse | FikeyControl | FikeyEvent;

/** The account the wallet exposes to the game - address only, never keys. */
export interface FikeyAccount {
  /** Owner's standard testnet address (where cash-outs settle, and what you fund). */
  address: string;
}

export interface FikeySession {
  active: boolean;
  /** shannons, as decimal strings (postMessage-safe, no bigint). */
  cap: string;
  spent: string;
  remaining: string;
  expiresAt: number;
}

export interface StartSessionParams {
  capCkb?: number;
  hours?: number;
  /** The game's own receiver-node pubkey (channel counterparty). Falls back
   *  to the wallet's configured default if omitted. */
  receiverPubkey?: string;
}

export interface PayParams {
  /** A Fiber invoice string the game obtained from its own receiver node. */
  invoice: string;
  /** Optional CKB amount, shown in the wallet's spend log. */
  amountCkb?: number;
}

export interface PayResult {
  ok: boolean;
  ms?: number;
  error?: string;
}

export interface CashOutResult {
  settlementTx?: string;
}

export function isFikeyMessage(value: unknown): value is FikeyMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { channel?: unknown }).channel === FIKEY_CHANNEL
  );
}
