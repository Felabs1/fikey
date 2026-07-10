/**
 * The keychain's key material - generated with WebCrypto randomness and
 * persisted in THIS origin's localStorage. Because the wallet runs at its
 * own origin (embedded cross-origin by games), the browser isolates these
 * keys from any embedding page: a game can never read them, only receive the
 * derived address and signed results over postMessage.
 *
 * localStorage is fine for a testnet keychain; a production build would keep
 * the owner key in a passkey / secure enclave. Same trust shape: client-held
 * keys, on-chain enforcement.
 */
import { ccc } from "@ckb-ccc/core";
import { secp256k1 } from "@noble/curves/secp256k1.js";

const STORAGE_KEY = "fikey.keychain.v1";

export interface Keys {
  ownerPrivateKey: string;
  sessionPrivateKey: string;
  ownerPubkeyHash: string;
  sessionPubkeyHash: string;
  ownerAddress: string;
}

function blake160(pubkey: Uint8Array): string {
  return ccc.hashCkb(pubkey).slice(0, 42);
}

function randomKey(): string {
  return ccc.hexFrom(crypto.getRandomValues(new Uint8Array(32)));
}

async function derive(ownerPrivateKey: string, sessionPrivateKey: string): Promise<Keys> {
  const ownerPubkeyHash = blake160(secp256k1.getPublicKey(ccc.bytesFrom(ownerPrivateKey), true));
  const sessionPubkeyHash = blake160(secp256k1.getPublicKey(ccc.bytesFrom(sessionPrivateKey), true));
  const client = new ccc.ClientPublicTestnet();
  const address = await ccc.Address.fromKnownScript(
    client,
    ccc.KnownScript.Secp256k1Blake160,
    ownerPubkeyHash,
  );
  return { ownerPrivateKey, sessionPrivateKey, ownerPubkeyHash, sessionPubkeyHash, ownerAddress: address.toString() };
}

export async function loadKeys(): Promise<Keys | null> {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (!stored) return null;
  try {
    const { ownerPrivateKey, sessionPrivateKey } = JSON.parse(stored) as {
      ownerPrivateKey: string;
      sessionPrivateKey: string;
    };
    return await derive(ownerPrivateKey, sessionPrivateKey);
  } catch {
    return null;
  }
}

export async function createKeys(): Promise<Keys> {
  const ownerPrivateKey = randomKey();
  const sessionPrivateKey = randomKey();
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ownerPrivateKey, sessionPrivateKey }));
  return derive(ownerPrivateKey, sessionPrivateKey);
}

export async function ensureKeys(): Promise<Keys> {
  return (await loadKeys()) ?? (await createKeys());
}
