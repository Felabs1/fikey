/**
 * Calls to the Fikey relay (apps/relay): vault provisioning (faucet) and
 * invoice creation on the game's receiver node. All same-origin - the
 * browser never talks to a Fiber node directly.
 */
import type { VaultRef } from "@fikey/sdk";

export interface ProvisionedVault {
  fundTxHash: string;
  vault: VaultRef;
}

export async function provisionVault(params: {
  ownerPubkeyHash: string;
  sessionPubkeyHash: string;
  capShannons: bigint;
  expiryMs: number;
}): Promise<ProvisionedVault> {
  const res = await fetch("/api/provision-vault", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ownerPubkeyHash: params.ownerPubkeyHash,
      sessionPubkeyHash: params.sessionPubkeyHash,
      capShannons: params.capShannons.toString(),
      expiryMs: params.expiryMs.toString(),
    }),
  });
  const data = (await res.json()) as ProvisionedVault & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `vault provisioning failed (HTTP ${res.status})`);
  return data;
}

interface NewInvoiceResult {
  invoice_address: string;
}

/** Fresh single-use invoice on the game's receiver node. One per payment. */
export async function createInvoice(amountShannons: bigint, description: string): Promise<string> {
  const res = await fetch("/rpc-receiver", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: Date.now(),
      jsonrpc: "2.0",
      method: "new_invoice",
      params: [
        {
          amount: `0x${amountShannons.toString(16)}`,
          currency: "Fibt",
          description,
        },
      ],
    }),
  });
  const data = (await res.json()) as { result?: NewInvoiceResult; error?: { message: string } };
  if (data.error) throw new Error(data.error.message);
  if (!data.result?.invoice_address) throw new Error("new_invoice returned no invoice_address");
  return data.result.invoice_address;
}

/** Newest live cell on the owner's standard lock = the settlement output. */
export async function findSettlementTx(ownerPubkeyHash: string): Promise<string | undefined> {
  const res = await fetch("/ckb-rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: Date.now(),
      jsonrpc: "2.0",
      method: "get_cells",
      params: [
        {
          script: {
            code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
            hash_type: "type",
            args: ownerPubkeyHash,
          },
          script_type: "lock",
          script_search_mode: "exact",
        },
        "desc",
        "0x1",
        null,
      ],
    }),
  });
  const data = (await res.json()) as {
    result?: { objects: { out_point: { tx_hash: string } }[] };
  };
  return data.result?.objects?.[0]?.out_point.tx_hash;
}
