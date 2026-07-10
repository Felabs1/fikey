/**
 * Encrypted keystore for the Fikey keychain.
 *
 * The owner + session private keys are generated with WebCrypto randomness
 * and stored ONLY as ciphertext: encrypted with AES-256-GCM under a key
 * derived from the user's password via PBKDF2 (210k iterations, SHA-256).
 * The password is never stored; without it the keystore is unreadable, even
 * to someone with full access to this browser's localStorage. Decryption
 * happens in memory on unlock and the plaintext keys never touch disk.
 *
 * Because the wallet runs at its own origin (embedded cross-origin by games),
 * the browser already isolates this storage from any embedding page; the
 * password gates access on top of that.
 */
import { ccc } from "@ckb-ccc/core";
import { secp256k1 } from "@noble/curves/secp256k1.js";

const STORE_KEY = "fikey.keystore.v1";
const PBKDF2_ITERATIONS = 210_000;

export interface Keys {
  ownerPrivateKey: string;
  sessionPrivateKey: string;
  ownerPubkeyHash: string;
  sessionPubkeyHash: string;
  ownerAddress: string;
}

interface Keystore {
  v: 1;
  salt: string; // base64
  iv: string; // base64
  data: string; // base64 AES-GCM ciphertext of { ownerPrivateKey, sessionPrivateKey }
}

const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
/** WebCrypto's lib.dom types want ArrayBuffer-backed BufferSource; our
 *  Uint8Arrays are ArrayBufferLike-backed, so bridge them explicitly. */
const bs = (u: Uint8Array): BufferSource => u as unknown as BufferSource;

async function deriveAesKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    bs(new TextEncoder().encode(password)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: bs(salt), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function blake160(pubkey: Uint8Array): string {
  return ccc.hashCkb(pubkey).slice(0, 42);
}

async function derive(ownerPrivateKey: string, sessionPrivateKey: string): Promise<Keys> {
  const ownerPubkeyHash = blake160(secp256k1.getPublicKey(ccc.bytesFrom(ownerPrivateKey), true));
  const sessionPubkeyHash = blake160(secp256k1.getPublicKey(ccc.bytesFrom(sessionPrivateKey), true));
  const client = new ccc.ClientPublicTestnet();
  const address = await ccc.Address.fromKnownScript(client, ccc.KnownScript.Secp256k1Blake160, ownerPubkeyHash);
  return { ownerPrivateKey, sessionPrivateKey, ownerPubkeyHash, sessionPubkeyHash, ownerAddress: address.toString() };
}

export function hasKeystore(): boolean {
  return localStorage.getItem(STORE_KEY) !== null;
}

/** Generate a fresh wallet, encrypt it under `password`, persist, and return the keys. */
export async function createKeystore(password: string): Promise<Keys> {
  const ownerPrivateKey = ccc.hexFrom(crypto.getRandomValues(new Uint8Array(32)));
  const sessionPrivateKey = ccc.hexFrom(crypto.getRandomValues(new Uint8Array(32)));

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(password, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify({ ownerPrivateKey, sessionPrivateKey }));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bs(iv) }, aesKey, bs(plaintext)));

  const store: Keystore = { v: 1, salt: toB64(salt), iv: toB64(iv), data: toB64(ciphertext) };
  localStorage.setItem(STORE_KEY, JSON.stringify(store));
  return derive(ownerPrivateKey, sessionPrivateKey);
}

/** Decrypt the keystore with `password`. Throws "wrong password" on failure. */
export async function unlockKeystore(password: string): Promise<Keys> {
  const raw = localStorage.getItem(STORE_KEY);
  if (!raw) throw new Error("no wallet found");
  const store = JSON.parse(raw) as Keystore;
  const aesKey = await deriveAesKey(password, fromB64(store.salt));
  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bs(fromB64(store.iv)) }, aesKey, bs(fromB64(store.data)));
  } catch {
    throw new Error("wrong password");
  }
  const { ownerPrivateKey, sessionPrivateKey } = JSON.parse(new TextDecoder().decode(plaintext)) as {
    ownerPrivateKey: string;
    sessionPrivateKey: string;
  };
  return derive(ownerPrivateKey, sessionPrivateKey);
}

/** Permanently remove the keystore (used by "reset wallet"). */
export function clearKeystore(): void {
  localStorage.removeItem(STORE_KEY);
}
