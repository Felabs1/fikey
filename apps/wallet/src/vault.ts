/**
 * Self-custodial vault creation: the wallet moves the user's OWN funds (that
 * they topped up from an external faucet) into a vault-locked cell whose args
 * commit their owner + session pubkey hashes, spending cap, and expiry. The
 * transaction is signed by the owner key in-browser - the operator never
 * funds or touches it. This is the on-chain root of Fikey's non-custody.
 */
import { ccc } from "@ckb-ccc/core";
import type { VaultRef } from "@fikey/sdk";
import {
  CKB_RPC_URL,
  VAULT_CODE_HASH,
  VAULT_DEPLOY_TX,
  CKB_AUTH_DEPLOY_TX,
  VAULT_CAPACITY_CKB,
} from "./config.js";

function ownerClientSigner(ownerPrivateKey: string) {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const signer = new ccc.SignerCkbPrivateKey(client, ownerPrivateKey);
  return { client, signer };
}

/** Spendable CKB (shannons) on the owner's standard address. */
export async function ownerBalance(ownerPrivateKey: string): Promise<bigint> {
  const { signer } = ownerClientSigner(ownerPrivateKey);
  return signer.getBalance();
}

/** 78-byte VaultArgs per packages/vault-script/src/args.rs. */
function buildVaultArgs(ownerHash20: string, sessionHash20: string, cap: bigint, expiryMs: bigint): string {
  const parts = [
    new Uint8Array([0]), // version
    new Uint8Array([0]), // owner algorithm id (Ckb)
    ccc.bytesFrom(ownerHash20),
    new Uint8Array([0]), // session algorithm id (Ckb)
    ccc.bytesFrom(sessionHash20),
    ccc.numLeToBytes(cap, 16),
    ccc.numLeToBytes(expiryMs, 8),
    new Uint8Array(11), // reserved
  ];
  const buf = ccc.bytesConcat(...parts);
  if (buf.length !== 78) throw new Error(`expected 78-byte args, got ${buf.length}`);
  return ccc.hexFrom(buf);
}

export function vaultRef(args: string): VaultRef {
  return {
    codeHash: VAULT_CODE_HASH,
    hashType: "data2",
    args,
    cellDeps: [
      { txHash: VAULT_DEPLOY_TX, index: 0, depType: "code" },
      { txHash: CKB_AUTH_DEPLOY_TX, index: 0, depType: "code" },
    ],
  };
}

export interface CreatedVault {
  txHash: string;
  vault: VaultRef;
}

/**
 * Build, sign (owner key), and broadcast the vault-creation tx, then wait for
 * it to confirm. Returns a VaultRef the session flow can fund a channel from.
 */
export async function createVaultCell(params: {
  ownerPrivateKey: string;
  ownerPubkeyHash: string;
  sessionPubkeyHash: string;
  capShannons: bigint;
  expiryMs: bigint;
}): Promise<CreatedVault> {
  const { client, signer } = ownerClientSigner(params.ownerPrivateKey);
  const args = buildVaultArgs(params.ownerPubkeyHash, params.sessionPubkeyHash, params.capShannons, params.expiryMs);
  const lock = { codeHash: VAULT_CODE_HASH, hashType: "data2" as const, args };

  const tx = ccc.Transaction.from({
    outputs: [{ lock, capacity: ccc.fixedPointFrom(VAULT_CAPACITY_CKB.toString(), 8) }],
  });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer);
  const txHash = await signer.sendTransaction(tx);
  await client.waitTransaction(txHash);

  return { txHash, vault: vaultRef(args) };
}
