/**
 * Minimal JSON-RPC client for talking to a Fiber node (fnn) directly over
 * HTTP, as an alternative to shelling out to fnn-cli.
 *
 * Request/response shapes below are confirmed (2026-07-08) against the fnn
 * source (`fiber-json-types::payment` / `fiber-lib::rpc::payment`), matching
 * what `fnn-cli payment send_payment` / `get_payment` sends on the wire - see
 * docs/RESEARCH.md.
 */

import type { PaymentStatus } from "./types.js";

/** Mirrors `SendPaymentCommandParams` - only the fields Fikey needs are sent. */
export interface SendPaymentParams {
  invoice: string;
}

/** Mirrors `GetPaymentCommandParams`. */
export interface GetPaymentParams {
  payment_hash: string;
}

/**
 * Mirrors `GetPaymentCommandResult`, which both `send_payment` and
 * `get_payment` return (send_payment returns the freshly-created payment's
 * initial status, not just a bare hash).
 */
export interface PaymentCommandResult {
  payment_hash: string;
  status: PaymentStatus;
  created_at: string;
  last_updated_at: string;
  failed_error: string | null;
  fee: string;
}

let nextId = 1;

/** Exported for reuse by other Fiber JSON-RPC callers outside this package (e.g. @fikey/session's channel-lifecycle RPCs). */
export async function callRpc<T>(nodeUrl: string, method: string, params: unknown[]): Promise<T> {
  const response = await fetch(nodeUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: nextId++,
      jsonrpc: "2.0",
      method,
      params,
    }),
  });

  if (!response.ok) {
    throw new Error(`Fiber RPC HTTP error: ${response.status} ${response.statusText}`);
  }

  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (body.error) {
    throw new Error(`Fiber RPC error: ${body.error.message}`);
  }
  return body.result as T;
}

export async function sendPayment(nodeUrl: string, invoice: string): Promise<PaymentCommandResult> {
  return callRpc<PaymentCommandResult>(nodeUrl, "send_payment", [{ invoice } satisfies SendPaymentParams]);
}

export async function getPayment(nodeUrl: string, paymentHash: string): Promise<PaymentCommandResult> {
  return callRpc<PaymentCommandResult>(nodeUrl, "get_payment", [
    { payment_hash: paymentHash } satisfies GetPaymentParams,
  ]);
}

/** Mirrors `ParseInvoiceParams`. */
export interface ParseInvoiceParams {
  invoice: string;
}

/**
 * Mirrors the parts of `CkbInvoice` Fikey needs. `amount` is `null` for an
 * invoice with no fixed amount (hex-encoded u128 shannons otherwise).
 */
export interface ParsedInvoice {
  amount: string | null;
}

export interface ParseInvoiceResult {
  invoice: ParsedInvoice;
}

/** Decodes an invoice address via the node's own `parse_invoice` RPC - no need to reimplement the encoding client-side. */
export async function parseInvoice(nodeUrl: string, invoice: string): Promise<ParsedInvoice> {
  const result = await callRpc<ParseInvoiceResult>(nodeUrl, "parse_invoice", [
    { invoice } satisfies ParseInvoiceParams,
  ]);
  return result.invoice;
}
