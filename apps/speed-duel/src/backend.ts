/**
 * The GAME's own backend calls. In Fikey's model the game owns the RECEIVING
 * side (its Fiber node issues invoices); the wallet owns the SPENDING side.
 * So the only backend call the game makes is creating a fresh invoice per
 * round - which it then hands to the wallet via fikey.pay({ invoice }).
 *
 * Routed through the game's relay (dev: Vite proxy -> apps/relay), which
 * whitelists new_invoice on the receiver node.
 */

interface NewInvoiceResult {
  invoice_address: string;
}

export async function createInvoice(amountShannons: bigint, description: string): Promise<string> {
  const res = await fetch("/rpc-receiver", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: Date.now(),
      jsonrpc: "2.0",
      method: "new_invoice",
      params: [{ amount: `0x${amountShannons.toString(16)}`, currency: "Fibt", description }],
    }),
  });
  const data = (await res.json()) as { result?: NewInvoiceResult; error?: { message: string } };
  if (data.error) throw new Error(data.error.message);
  if (!data.result?.invoice_address) throw new Error("new_invoice returned no invoice_address");
  return data.result.invoice_address;
}
