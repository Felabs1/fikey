/**
 * Status of a single Fiber payment, as reported by `get_payment` / `send_payment`.
 * Transitions `Created -> Inflight -> Success | Failed` (confirmed against
 * `fiber-json-types::payment::PaymentStatus` in the fnn source, 2026-07-08).
 */
export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";

export interface PaymentResult {
  invoice: string;
  status: PaymentStatus;
  paymentHash?: string;
  error?: string;
}

export interface QueueConfig {
  /** Base URL of the Fiber node's JSON-RPC endpoint. */
  nodeUrl: string;
  /** How often to poll `get_payment` while a payment is in flight. */
  pollIntervalMs: number;
  /** Give up waiting for a terminal status after this long (resolves as Failed, does not throw). */
  maxWaitTimeoutMs: number;
}
