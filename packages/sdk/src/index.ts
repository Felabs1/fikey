/**
 * Public developer-facing surface of Fikey. This is the package a game/app
 * would install - it re-exports the session lifecycle API with no direct
 * exposure of the underlying payment queue.
 */
export { createSession, pay, closeSession, getStatus } from "@fikey/session";
export type {
  Session,
  SessionConfig,
  SessionStatus,
  SessionState,
  VaultRef,
  PaymentResult,
} from "@fikey/session";
