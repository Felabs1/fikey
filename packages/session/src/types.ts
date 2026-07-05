export type SessionState = "pending" | "open" | "closed" | "expired";

export interface SessionConfig {
  /** Spending cap for the session key, in shannons. Mirrors the vault script's `cap` arg. */
  cap: bigint;
  /** Absolute expiry, unix ms. Mirrors the vault script's `expiry_ms` arg. */
  expiresAt: number;
  /** Fiber node RPC endpoint to open the channel against. */
  nodeUrl: string;
}

export interface Session {
  id: string;
  cap: bigint;
  spent: bigint;
  expiresAt: number;
  nodeUrl: string;
  /** Set once the Fiber channel is actually open. */
  channelId?: string;
  status: SessionState;
}

export interface SessionStatus {
  remainingBudget: bigint;
  expiresAt: number;
  channelState: SessionState;
}
