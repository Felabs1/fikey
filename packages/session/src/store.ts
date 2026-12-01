/**
 * Durable session records - what makes a session recoverable after the JS
 * runtime that created it is gone (tab close, reload, iframe crash).
 *
 * Why this exists: the channel a session opens OUTLIVES the page. Before this
 * layer, `sessions`/`queues`/`configs` lived only in module-level Maps, so a
 * reload between createSession and closeSession lost the channelId - leaving
 * the channel open on the node with the vault's funds inside and nothing that
 * would ever close it. The funds stay bounded by the cap, but stranded until
 * a human force-closes by hand (sister-project supervised testing produced
 * exactly this three times in one afternoon; recovery needed chain forensics
 * no player will ever do). Every state change that matters for recovery is
 * therefore written through to a SessionStore the moment it happens, and
 * `resumeSessions()` (session.ts) rebuilds live sessions from these records.
 *
 * What is deliberately NOT persisted:
 *  - the session private key: it signs only the funding tx; a resumed session
 *    can pay and close without it (payments and shutdown are node RPCs).
 *    Keys stay in the keychain's own storage (apps/wallet/src/keys.ts).
 *  - cap / expiry: parsed from the persisted vault args on resume, same as at
 *    creation - they can never drift from what's actually on-chain (see
 *    VaultRef's args doc).
 *
 * The store itself is a dumb synchronous KV of JSON-serializable records:
 * localStorage-backed in the keychain (survives reloads at the wallet
 * origin), in-memory by default (tests, one-shot node scripts).
 */
import type { SessionState, VaultRef } from "./types.js";

/** One recoverable session, exactly as written through by session.ts. */
export interface PersistedSession {
  id: string;
  createdAt: number;
  status: SessionState;
  /** Absent if the crash happened before open_channel_with_external_funding returned. */
  channelId?: string;
  /** Shannons, decimal string (bigint doesn't survive JSON). */
  spent: string;
  nodeUrl: string;
  ckbRpcUrl: string;
  peerPubkey: string;
  vault: VaultRef;
}

export interface SessionStore {
  list(): PersistedSession[];
  put(record: PersistedSession): void;
  remove(sessionId: string): void;
}

/** Default store - no durability. Fine for tests and one-shot scripts; a
 *  keychain MUST swap in a WebStorageSessionStore (setSessionStore). */
export class MemorySessionStore implements SessionStore {
  private records = new Map<string, PersistedSession>();
  list(): PersistedSession[] {
    return [...this.records.values()];
  }
  put(record: PersistedSession): void {
    this.records.set(record.id, record);
  }
  remove(sessionId: string): void {
    this.records.delete(sessionId);
  }
}

/** The subset of the DOM Storage interface the store needs - structural, so
 *  the package keeps no DOM lib dependency. */
export interface KVStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const DEFAULT_STORAGE_KEY = "fikey.sessions.v1";

/**
 * localStorage-backed store for the keychain origin. All records live under
 * one key as a JSON array - sessions are few (typically 0 or 1 per player),
 * so read-modify-write per operation is fine and keeps the storage
 * self-describing. A corrupt blob is treated as empty rather than thrown on:
 * losing records degrades to the pre-durability behavior, which is strictly
 * worse than any recovery this layer can offer, but better than a keychain
 * that can't boot.
 */
export class WebStorageSessionStore implements SessionStore {
  constructor(
    private readonly storage: KVStorage,
    private readonly storageKey: string = DEFAULT_STORAGE_KEY,
  ) {}

  list(): PersistedSession[] {
    const raw = this.storage.getItem(this.storageKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as PersistedSession[]) : [];
    } catch {
      return [];
    }
  }

  put(record: PersistedSession): void {
    const records = this.list().filter((r) => r.id !== record.id);
    records.push(record);
    this.storage.setItem(this.storageKey, JSON.stringify(records));
  }

  remove(sessionId: string): void {
    const records = this.list().filter((r) => r.id !== sessionId);
    if (records.length === 0) this.storage.removeItem(this.storageKey);
    else this.storage.setItem(this.storageKey, JSON.stringify(records));
  }
}
