/**
 * Public developer-facing surface of Fikey. This is the package a game/app
 * would install - it re-exports the session lifecycle API with no direct
 * exposure of the underlying payment queue.
 *
 * The recovery API (setSessionStore/resumeSessions/abandonSession/syncSession,
 * plus the lower-level resumeSession for callers doing their own persistence)
 * is part of the public surface on purpose: a session's channel outlives the
 * page, so any embedder that can create sessions must also be able to find
 * and settle them again after a reload - otherwise a closed tab strands the
 * vault's funded balance in a channel nothing will ever close.
 */
export {
  createSession,
  pay,
  closeSession,
  getStatus,
  setSessionStore,
  resumeSessions,
  resumeSession,
  abandonSession,
  syncSession,
  MemorySessionStore,
  WebStorageSessionStore,
} from "@fikey/session";
export type {
  Session,
  SessionConfig,
  SessionStatus,
  SessionState,
  VaultRef,
  PaymentResult,
  ResumeReport,
  ResumeSessionParams,
  SessionStore,
  PersistedSession,
  KVStorage,
} from "@fikey/session";
