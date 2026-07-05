export interface WalletKeypair {
  address: string;
  // TODO: real client-side keypair generation (secp256k1) + secure storage
  // of the private key. This stub returns a fake address only.
  privateKeyHex: string;
}

/**
 * TODO: generate a real secp256k1 keypair client-side (e.g. via a WASM or
 * pure-JS secp256k1 library) and derive the owner_auth pubkey hash the
 * vault script expects. Stubbed for now with fake random-looking values so
 * the demo UI has something to display.
 */
export function createWallet(): WalletKeypair {
  const fakeKey = Array.from({ length: 20 }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0"),
  ).join("");

  return {
    address: `ckt1fake${fakeKey.slice(0, 16)}`,
    privateKeyHex: `0x${fakeKey}${fakeKey}`,
  };
}
