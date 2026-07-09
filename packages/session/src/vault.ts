/**
 * Real CKB transaction signing for the vault lock script (packages/vault-script).
 * Signature scheme confirmed live against testnet - see docs/RESEARCH.md
 * "vault-script build/toolchain notes" and the Phase 3 test harness
 * (packages/vault-script/tests/vault_tests.rs), which this logic mirrors.
 */
import { ccc } from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { JsonScript, JsonTransaction } from "./channel-rpc.js";
import type { VaultRef } from "./types.js";

export interface ParsedVaultArgs {
  ownerAuthHash: string;
  sessionAuthHash: string;
  cap: bigint;
  expiryMs: number;
}

/** Decodes the 78-byte VaultArgs layout - see packages/vault-script/src/args.rs. */
export function parseVaultArgs(argsHex: string): ParsedVaultArgs {
  const bytes = ccc.bytesFrom(argsHex);
  if (bytes.length !== 78) {
    throw new Error(`expected 78-byte VaultArgs, got ${bytes.length} bytes`);
  }
  if (bytes[0] !== 0) {
    throw new Error(`unsupported VaultArgs version ${bytes[0]}`);
  }
  const ownerAuthHash = ccc.hexFrom(bytes.slice(2, 22)); // skip algorithm_id byte at [1]
  const sessionAuthHash = ccc.hexFrom(bytes.slice(23, 43)); // skip algorithm_id byte at [22]
  const cap = ccc.numFromBytes(bytes.slice(43, 59));
  const expiryMs = Number(ccc.numFromBytes(bytes.slice(59, 67)));
  return { ownerAuthHash, sessionAuthHash, cap, expiryMs };
}

/** 66-byte WitnessArgs.lock content per witness.rs: 1-byte path flag + 65-byte signature. */
function buildWitnessLock(pathFlag: number, signature65: Uint8Array): Uint8Array {
  return ccc.bytesConcat(new Uint8Array([pathFlag]), signature65);
}

function scriptsEqual(a: JsonScript, b: { codeHash: string; hashType: string; args: string }): boolean {
  return (
    a.code_hash.toLowerCase() === b.codeHash.toLowerCase() &&
    a.hash_type === b.hashType &&
    a.args.toLowerCase() === b.args.toLowerCase()
  );
}

/**
 * Signs an unsigned funding tx's vault input group via the given path
 * (0 = owner, 1 = session), replicating ckb-auth's generate_sighash_all
 * algorithm and producing a real recoverable secp256k1 signature - see
 * docs/RESEARCH.md "vault-script build/toolchain notes" for how this
 * exact scheme was confirmed against the live deployed vault script.
 *
 * Handles MULTIPLE vault inputs in the same tx: once a vault has been spent
 * from before, its change output shares the same lock, and Fiber's funding
 * builder will happily collect several vault cells into one funding tx
 * (confirmed live - see docs/RESEARCH.md "vault as external funding lock").
 * All same-lock inputs form one script group with ONE signature in the
 * group's first witness slot; generate_sighash_all hashes that first
 * witness with its lock zeroed PLUS every remaining group witness verbatim
 * (length-prefixed), plus any witnesses beyond the input count - so those
 * slots must be hashed exactly as they will appear in the submitted tx.
 */
export async function signVaultFundingTx(params: {
  ckbRpcUrl: string;
  unsignedTx: JsonTransaction;
  vault: VaultRef;
  pathFlag: 0 | 1;
  privateKeyHex: string;
}): Promise<JsonTransaction> {
  const { ckbRpcUrl, unsignedTx, vault, pathFlag, privateKeyHex } = params;

  // ClientPublicTestnet accepts a URL override; the vault script's target
  // chain is testnet (matching every Phase 2/3 deployment so far), but the
  // actual endpoint stays caller-controlled via ckbRpcUrl.
  // NOTE: the session path's on-chain expiry check (entry.rs
  // check_not_expired) would ideally use a HeaderDep as a "current time"
  // source, but confirmed live that `submit_signed_funding_tx` rejects any
  // change to the raw transaction beyond witnesses - so a header dep can
  // never be added here. The vault script now treats a missing header dep
  // as "can't check, don't enforce" rather than failing closed; see
  // docs/RESEARCH.md "vault used as an external funding lock". Cap
  // enforcement (independent of this) still bounds the spend.
  const client = new ccc.ClientPublicTestnet({ url: ckbRpcUrl });
  const tx = JsonRpcTransformers.transactionTo(unsignedTx as unknown as Parameters<typeof JsonRpcTransformers.transactionTo>[0]);

  const vaultInputIndices: number[] = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const cell = await tx.inputs[i].getCell(client);
    if (scriptsEqual({ code_hash: cell.cellOutput.lock.codeHash, hash_type: cell.cellOutput.lock.hashType, args: cell.cellOutput.lock.args }, vault)) {
      vaultInputIndices.push(i);
    }
  }
  if (vaultInputIndices.length === 0) {
    throw new Error("no input in the unsigned funding tx uses the vault's lock script");
  }
  // The group's signature lives in the witness slot of the group's FIRST
  // input; the other group inputs' witness slots are left exactly as Fiber
  // built them (they're covered by the sighash below, so they must not
  // change after signing).
  const vaultInputIndex = vaultInputIndices[0];

  // Placeholder witness (whole 66-byte lock zeroed, correct length) to
  // compute the sighash message. ckb-auth's generate_sighash_all zeros the
  // ENTIRE lock field before hashing - not just the signature - so path_flag
  // must be zeroed here too, even though it's a real non-zero byte in the
  // final witness. (Confirmed live: an earlier version kept path_flag as a
  // real byte here, producing a message that didn't match what the on-chain
  // script recomputes, and every session-path spend failed with AuthFailed.
  // packages/vault-script/tests/vault_tests.rs's own sighash_message got this
  // right from the start - see its `vec![0u8; witness_lock_len]`.)
  const placeholderLock = new Uint8Array(buildWitnessLock(pathFlag, new Uint8Array(65)).length);
  const witnesses = [...tx.witnesses];
  while (witnesses.length < tx.inputs.length) witnesses.push("0x");
  witnesses[vaultInputIndex] = ccc.hexFrom(
    ccc.WitnessArgs.from({ lock: ccc.hexFrom(placeholderLock) }).toBytes(),
  );

  // Faithful generate_sighash_all preimage: tx_hash, then the group's first
  // witness (length-prefixed, lock zeroed via the placeholder above), then
  // every REMAINING group witness verbatim (length-prefixed), then any
  // witnesses beyond the input count (length-prefixed).
  const txHash = ccc.bytesFrom(tx.hash());
  const firstWitnessBytes = ccc.bytesFrom(witnesses[vaultInputIndex]);
  let preimage = ccc.bytesConcat(txHash, ccc.numLeToBytes(firstWitnessBytes.length, 8), firstWitnessBytes);
  for (const index of vaultInputIndices.slice(1)) {
    const groupWitness = ccc.bytesFrom(witnesses[index]);
    preimage = ccc.bytesConcat(preimage, ccc.numLeToBytes(groupWitness.length, 8), groupWitness);
  }
  for (let i = tx.inputs.length; i < witnesses.length; i++) {
    const extraWitness = ccc.bytesFrom(witnesses[i]);
    preimage = ccc.bytesConcat(preimage, ccc.numLeToBytes(extraWitness.length, 8), extraWitness);
  }
  const message = ccc.bytesFrom(ccc.hashCkb(preimage));

  const privateKeyBytes = ccc.bytesFrom(privateKeyHex);
  // noble's "recovered" format is [recovery, r, s]; CKB's convention is
  // [r, s, recovery] (matching ckb-sdk-rust's recoverable signature) -
  // reslice into the right order (deterministic RFC6979 sig, safe to reslice).
  // prehash: false is load-bearing: noble v2 sha256-hashes the input by
  // default before signing, but `message` is already the final blake2b
  // sighash that on-chain ckb-auth recovers the pubkey over directly.
  // (Confirmed live: without it every session spend failed with AuthFailed -
  // the signature was over sha256(sighash), recovering a wrong pubkey.)
  const recoveredBytes = secp256k1.sign(message, privateKeyBytes, { format: "recovered", prehash: false });
  const recovery = recoveredBytes[0];
  const compact = recoveredBytes.slice(1);
  const fullSig = ccc.bytesConcat(compact, new Uint8Array([recovery]));

  const realLock = buildWitnessLock(pathFlag, fullSig);
  witnesses[vaultInputIndex] = ccc.hexFrom(ccc.WitnessArgs.from({ lock: ccc.hexFrom(realLock) }).toBytes());

  return JsonRpcTransformers.transactionFrom(
    ccc.Transaction.from({ ...tx, witnesses }),
  ) as unknown as JsonTransaction;
}
