/**
 * Minimal JSON-RPC client for talking to a Fiber node (fnn) directly over
 * HTTP, as an alternative to shelling out to fnn-cli.
 *
 * TODO(research): the exact request/response shapes below for `send_payment`
 * and `get_payment` are NOT confirmed against a live node yet - see
 * docs/RESEARCH.md. Field names, nesting, and the terminal status enum
 * values are all placeholders until verified.
 */

export interface RpcRequest {
  invoice: string;
}

export interface SendPaymentResponse {
  // TODO(research): confirm actual field name(s) - payment_hash? id?
  payment_hash: string;
}

export interface GetPaymentResponse {
  payment_hash: string;
  // TODO(research): confirm actual status enum values reported by the node.
  status: "Inflight" | "Success" | "Failed";
  failed_error?: string;
}

let nextId = 1;

async function callRpc<T>(nodeUrl: string, method: string, params: unknown[]): Promise<T> {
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

// TODO(research): confirm the `send_payment` method name and param shape
// against a running fnn node (this is a guess based on the general Fiber
// RPC naming convention).
export async function sendPayment(nodeUrl: string, invoice: string): Promise<SendPaymentResponse> {
  return callRpc<SendPaymentResponse>(nodeUrl, "send_payment", [{ invoice } satisfies RpcRequest]);
}

// TODO(research): confirm the `get_payment` method name and param shape.
export async function getPayment(nodeUrl: string, paymentHash: string): Promise<GetPaymentResponse> {
  return callRpc<GetPaymentResponse>(nodeUrl, "get_payment", [{ payment_hash: paymentHash }]);
}
