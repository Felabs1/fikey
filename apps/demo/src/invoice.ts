// invoice.ts
// -----------------------------------------------------------------------------
// Creates a fresh, single-use Fiber invoice on the RECEIVER node.
//
// Important: in the two-node demo, node1 (payer) and node2 (receiver) are
// different nodes on different RPC ports. Invoices are issued by whoever will
// RECEIVE the payment, so this must call node2's RPC — NOT the same node that
// sends the payment. See the two-URL note at the bottom of this file.
//
// Each invoice is single-use: a Fiber node rejects a second payment to the same
// invoice ("payment session already exists"). Call createInvoice() once per
// payment, right before you pay it.
// -----------------------------------------------------------------------------

// Routed through a Vite dev proxy entry that points at node2 (see the
// vite.config.ts note below). In production this becomes your backend's
// receiver endpoint, not a browser-reachable node.
const RECEIVER_NODE_URL = "/rpc-receiver"; // TODO: add this proxy target -> http://127.0.0.1:8237

export interface CreateInvoiceParams {
  /** Amount in shannons (1 CKB = 100_000_000 shannons). */
  amount: bigint;
  /** Human-readable description shown on the invoice. */
  description?: string;
  /** Testnet uses "Fibt". TODO: confirm the value your node expects. */
  currency?: string;
}

/** Encode a bigint as a 0x-prefixed hex string, the form Fiber's RPC expects
 *  for amounts (e.g. 10_000_000 -> "0x989680"). */
function toRpcHex(value: bigint): string {
  return `0x${value.toString(16)}`;
}

/** Minimal JSON-RPC 2.0 call helper. */
async function rpcCall<T>(
  url: string,
  method: string,
  params: unknown[],
): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params,
    }),
  });

  if (!response.ok) {
    throw new Error(`RPC HTTP ${response.status} calling ${method}`);
  }

  const data = (await response.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };

  if (data.error) {
    throw new Error(`RPC error ${data.error.code}: ${data.error.message}`);
  }
  if (data.result === undefined) {
    throw new Error(`RPC returned no result for ${method}`);
  }
  return data.result;
}

// Shape of the new_invoice result. We confirmed `invoice_address` exists from
// the CLI's raw JSON output earlier; other fields are ignored here.
interface NewInvoiceResult {
  invoice_address: string;
  // invoice: { ... }  // full invoice object also returned, not needed here
}

/**
 * Create a fresh invoice on the receiver node and return its payable address
 * (the `fibt1...` string).
 *
 * TODO to verify against your running node:
 *   1. Param wrapping — Fiber's Rust RPC generally takes a single struct as a
 *      positional param, hence params: [ { ... } ]. Confirm it's not an object.
 *   2. Field names — amount / currency / description match the CLI flags and the
 *      fiber-js wrapper. Confirm casing (snake_case) once against a live call.
 *   3. Whether payment_preimage is required. The CLI omits it and the node
 *      generates one; if your node rejects the call, add a random 32-byte hex
 *      preimage here.
 */
export async function createInvoice(
  params: CreateInvoiceParams,
): Promise<string> {
  const { amount, description = "fikey payment", currency = "Fibt" } = params;

  const result = await rpcCall<NewInvoiceResult>(
    RECEIVER_NODE_URL,
    "new_invoice",
    [
      {
        amount: toRpcHex(amount),
        currency,
        description,
        // payment_preimage: randomHash(),  // add if your node requires it
      },
    ],
  );

  if (!result.invoice_address) {
    throw new Error("new_invoice returned no invoice_address");
  }
  return result.invoice_address;
}

// -----------------------------------------------------------------------------
// vite.config.ts — you need a SECOND proxy entry so the browser can reach node2.
// Your existing "/rpc" points at node1 (8227, the payer). Add node2 (8237):
//
//   server: {
//     proxy: {
//       "/rpc":          { target: "http://127.0.0.1:8227", changeOrigin: true,
//                          rewrite: (p) => p.replace(/^\/rpc/, "") },
//       "/rpc-receiver": { target: "http://127.0.0.1:8237", changeOrigin: true,
//                          rewrite: (p) => p.replace(/^\/rpc-receiver/, "") },
//     },
//   },
//
// In production neither of these is browser-reachable — both calls go through
// your backend, which talks to the nodes server-side. This two-URL split in the
// browser is a dev-only convenience.
// -----------------------------------------------------------------------------
