/**
 * "stale" is a recovery-only state: a persisted session whose channel can no
 * longer be found (or never got a channel id before a crash). It is not
 * payable; the only exits are abandonSession() (clears the node's funding-cell
 * reservation and drops the record) or, if the channel later shows up in
 * list_channels, a resumeSessions() pass promoting it back.
 */
export type SessionState = "pending" | "open" | "closed" | "expired" | "stale";

export interface VaultCellDep {
  txHash: string;
  index: number;
  depType: "code" | "dep_group";
}

/** A vault lock script that already exists on-chain and already holds funds. */
export interface VaultRef {
  /** vault-script's deployed code_hash (see docs/EXECUTION_PLAN.md Phase 3 item 2 for the current one). */
  codeHash: string;
  hashType: "type" | "data" | "data1" | "data2";
  /** Raw 78-byte VaultArgs hex, matching args.rs's layout exactly (cap/expiry_ms are read from here, not passed separately, so they can never drift from what's actually on-chain). */
  args: string;
  /**
   * Cell deps needed to load and execute the vault script: its own
   * deployed cell, plus ckb-auth's (the vault spawns into it - see
   * docs/RESEARCH.md "vault-script build/toolchain notes"). Required by
   * `open_channel_with_external_funding`'s `funding_lock_script_cell_deps`
   * for any lock script that isn't a genesis default - see that RPC's own
   * field doc.
   */
  cellDeps: VaultCellDep[];
}

export interface SessionConfig {
  /** Fiber node RPC endpoint to open the channel against. */
  nodeUrl: string;
  /** The underlying CKB node RPC (fnn's own `ckb.rpc_url`) - needed to resolve which input in the funding tx is the vault's, for signing. */
  ckbRpcUrl: string;
  /** Peer pubkey to open the channel with - must already be connected via connect_peer. */
  peerPubkey: string;
  /** Real secp256k1 private key (hex) for the vault's session_auth path. Signs the funding tx - this is the delegated, capped/time-limited authority the vault grants, used here with no owner interaction. */
  sessionPrivateKey: string;
  /** The already-deployed, already-funded vault to open the channel from. */
  vault: VaultRef;
  /** CKB amount (shannons) to fund the new channel with. Must be within the vault's on-chain cap. */
  fundingAmount: bigint;
  /**
   * Optional hook for UI feedback during the multi-step channel-open flow
   * (1-2 minutes on testnet): called with a short human-readable message at
   * each stage, including live channel-state updates while waiting for the
   * funding tx to confirm.
   */
  onProgress?: (message: string) => void;
}

export interface Session {
  id: string;
  /** Parsed from vault.args at creation time - see VaultRef. */
  cap: bigint;
  spent: bigint;
  /** Parsed from vault.args at creation time - see VaultRef. */
  expiresAt: number;
  nodeUrl: string;
  /** Set once open_channel_with_external_funding returns a real channel id. */
  channelId?: string;
  status: SessionState;
}

export interface SessionStatus {
  remainingBudget: bigint;
  expiresAt: number;
  channelState: SessionState;
}
