/**
 * Real in-browser wallet for the arcade demo (replaces the old demo stub).
 *
 * Generates genuine secp256k1 owner + session keypairs with WebCrypto
 * randomness and persists them in localStorage. The owner key never leaves
 * this browser - the faucet only ever sees the 20-byte pubkey HASHES it
 * commits into the vault args, and the relay/nodes only ever see signatures.
 *
 * localStorage is fine for a testnet demo; a production wallet would keep
 * the owner key in a passkey/secure enclave. Same trust shape either way:
 * client-held keys, on-chain enforcement.
 */
import { ccc } from "@ckb-ccc/core";
import { secp256k1 } from "@noble/curves/secp256k1.js";

const STORAGE_KEY = "fikey.wallet.v1";

export interface Wallet {
  ownerPrivateKey: string;
  sessionPrivateKey: string;
  ownerPubkeyHash: string;
  sessionPubkeyHash: string;
  /** Owner's standard testnet address (where cash-outs settle). */
  ownerAddress: string;
}

function blake160(pubkey: Uint8Array): string {
  return ccc.hashCkb(pubkey).slice(0, 42);
}

function randomKey(): string {
  return ccc.hexFrom(crypto.getRandomValues(new Uint8Array(32)));
}

async function derive(ownerPrivateKey: string, sessionPrivateKey: string): Promise<Wallet> {
  const ownerPubkeyHash = blake160(secp256k1.getPublicKey(ccc.bytesFrom(ownerPrivateKey), true));
  const sessionPubkeyHash = blake160(secp256k1.getPublicKey(ccc.bytesFrom(sessionPrivateKey), true));
  // Testnet address for the owner's standard secp256k1 lock. Known-script
  // info is bundled with the client - no network round-trip.
  const client = new ccc.ClientPublicTestnet();
  const address = await ccc.Address.fromKnownScript(
    client,
    ccc.KnownScript.Secp256k1Blake160,
    ownerPubkeyHash,
  );
  return {
    ownerPrivateKey,
    sessionPrivateKey,
    ownerPubkeyHash,
    sessionPubkeyHash,
    ownerAddress: address.toString(),
  };
}

/** Load the persisted wallet, or create + persist a fresh one. */
export async function ensureWallet(): Promise<{ wallet: Wallet; created: boolean }> {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored) {
    try {
      const { ownerPrivateKey, sessionPrivateKey } = JSON.parse(stored) as {
        ownerPrivateKey: string;
        sessionPrivateKey: string;
      };
      return { wallet: await derive(ownerPrivateKey, sessionPrivateKey), created: false };
    } catch {
      // Corrupt entry - fall through and regenerate.
    }
  }
  const ownerPrivateKey = randomKey();
  const sessionPrivateKey = randomKey();
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ownerPrivateKey, sessionPrivateKey }));
  return { wallet: await derive(ownerPrivateKey, sessionPrivateKey), created: true };
}
