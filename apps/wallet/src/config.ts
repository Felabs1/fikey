/**
 * Wallet deployment config. Endpoints are relative - the Vite dev proxy (or
 * the relay's static hosting in prod) forwards them to the whitelisting
 * relay. The vault-script + ckb-auth cells are the current testnet
 * deployment (see docs/EXECUTION_PLAN.md Phase 3 item 2).
 */

export const FIBER_NODE_URL = "/rpc";
/** Receiver node (channel peer) via the relay - used only to clear the
 *  peer-side reservation of a stuck channel open (abandonSession). */
export const FIBER_RECEIVER_URL = "/rpc-receiver";
export const CKB_RPC_URL = "/ckb-rpc";

/** Default channel counterparty (the demo operator's receiver node, node2). A
 *  game may override this per session via startSession({ receiverPubkey }). */
export const DEFAULT_RECEIVER_PUBKEY =
  "021ebbaf3ebe084ebfb0e8d4e2d2c578cb06ff68f86d4d2d4a2bbcf4d043a51b84";

export const VAULT_CODE_HASH =
  "0x55b94fe60af6576e0ccf168dfe3721436eb384aefe18a9c23708f00d8148c32c";
export const VAULT_DEPLOY_TX =
  "0x3ada53ced9686aa4a297dc55b1750b685d312c5c6de455e1ecd6bfa002b57b27";
export const CKB_AUTH_DEPLOY_TX =
  "0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7";

/** Capacity locked into each session's vault cell (>= funding + change min). */
export const VAULT_CAPACITY_CKB = 400n;
/** CKB moved into the payment channel. Above Fiber's stacked minimums (raw
 *  >= 120, and effective = funding - 120 >= the peer's 100 auto-accept min),
 *  under the vault cap. See docs/RESEARCH.md. */
export const FUNDING_AMOUNT = 25_000_000_000n; // 250 CKB
/** Owner balance needed before a session can be created (vault + fee). */
export const MIN_OWNER_BALANCE = 40_500_000_000n; // 405 CKB

export const DEFAULT_CAP_SHANNONS = 30_000_000_000n; // 300 CKB
export const DEFAULT_SESSION_HOURS = 2;

export const EXTERNAL_FAUCET_URL = "https://faucet.nervos.org/";
export const EXPLORER_TX_URL = "https://pudge.explorer.nervos.org/transaction/";
