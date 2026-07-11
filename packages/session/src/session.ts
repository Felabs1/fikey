import { parseInvoice, PaymentQueue } from "@fikey/queue";
import type { PaymentResult, QueueConfig } from "@fikey/queue";
import {
  abandonChannel,
  openChannelWithExternalFunding,
  listChannels,
  shutdownChannel,
  submitSignedFundingTx,
} from "./channel-rpc.js";
import { parseVaultArgs, signVaultFundingTx } from "./vault.js";
import { MemorySessionStore } from "./store.js";
import type { PersistedSession, SessionStore } from "./store.js";
import type { Session, SessionConfig, SessionStatus } from "./types.js";

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_MAX_WAIT_TIMEOUT_MS = 30_000;
const CHANNEL_READY_POLL_INTERVAL_MS = 3_000;
// A funding tx with a co-signing counterparty contribution (the channel
// peer's own reserve, added automatically by Fiber - see docs/RESEARCH.md)
// can take longer to reach ChannelReady than a single-party funding tx.
const CHANNEL_READY_TIMEOUT_MS = 240_000;
const CHANNEL_CLOSED_POLL_INTERVAL_MS = 3_000;
const CHANNEL_CLOSED_TIMEOUT_MS = 240_000;

// Standard secp256k1_blake160_sighash_all (same genesis type-script hash on
// mainnet and testnet). closeSession settles the channel balance to this
// lock with the OWNER's pubkey hash as args - fnn's ShutdownChannelParams
// only supports this lock as a close_script "for now" (see channel-rpc.ts).
const SECP256K1_BLAKE160_CODE_HASH = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";

const sessions = new Map<string, Session>();
const queues = new Map<string, PaymentQueue>();
// closeSession/resumeSessions need the vault (owner pubkey hash lives in its
// args), peer pubkey and endpoints - NOT the session private key, which signs
// only the funding tx. Keeping the stored shape down to this subset is what
// lets a session resumed after a reload (no key in scope) still close.
type SessionEndpoints = Pick<SessionConfig, "nodeUrl" | "ckbRpcUrl" | "peerPubkey" | "vault">;
const configs = new Map<string, SessionEndpoints>();

// Where sessions survive the page. Defaults to memory (tests, scripts); a
// keychain must call setSessionStore(new WebStorageSessionStore(localStorage))
// BEFORE its first createSession/resumeSessions, or recovery silently
// degrades to the old lose-the-channel-on-reload behavior.
let store: SessionStore = new MemorySessionStore();

export function setSessionStore(next: SessionStore): void {
  store = next;
}

/** Write-through: every state change that recovery depends on lands in the
 *  store the moment it happens (channel id assignment, spent, status). */
function persist(session: Session, endpoints: SessionEndpoints): void {
  const createdAt = store.list().find((r) => r.id === session.id)?.createdAt ?? Date.now();
  store.put({
    id: session.id,
    createdAt,
    status: session.status,
    channelId: session.channelId,
    spent: session.spent.toString(),
    nodeUrl: endpoints.nodeUrl,
    ckbRpcUrl: endpoints.ckbRpcUrl,
    peerPubkey: endpoints.peerPubkey,
    vault: endpoints.vault,
  });
}

function randomSessionId(): string {
  return `sess_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Opens a real Fiber channel funded by an already-deployed, already-funded
 * vault cell (config.vault), signed via the vault's session path (path_flag
 * 1) - the delegated, capped/time-limited authority the vault grants,
 * exercised here with no owner interaction. See docs/EXECUTION_PLAN.md
 * Phase 4 item 1 for this task's scope (assumes the vault already exists
 * and holds funds; does not create or fund a vault itself).
 */
export async function createSession(config: SessionConfig): Promise<Session> {
  const { cap, expiryMs } = parseVaultArgs(config.vault.args);

  const session: Session = {
    id: randomSessionId(),
    cap,
    spent: 0n,
    expiresAt: expiryMs,
    nodeUrl: config.nodeUrl,
    channelId: undefined,
    status: "pending",
  };
  sessions.set(session.id, session);
  configs.set(session.id, config);
  queues.set(
    session.id,
    new PaymentQueue({
      nodeUrl: config.nodeUrl,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      maxWaitTimeoutMs: DEFAULT_MAX_WAIT_TIMEOUT_MS,
    } satisfies QueueConfig),
  );
  // Persisted BEFORE the open attempt: a crash from here on leaves a record
  // (possibly with no channelId yet) that resumeSessions() will surface as
  // "stale" instead of silently stranding whatever the attempt reserved.
  persist(session, config);

  const progress = config.onProgress ?? (() => {});

  const vaultLockScript = { code_hash: config.vault.codeHash, hash_type: config.vault.hashType, args: config.vault.args };
  progress("Requesting channel open (node builds the unsigned funding tx)...");
  const { channel_id, unsigned_funding_tx } = await openChannelWithExternalFunding(config.nodeUrl, {
    pubkey: config.peerPubkey,
    funding_amount: `0x${config.fundingAmount.toString(16)}`,
    public: true,
    shutdown_script: vaultLockScript,
    funding_lock_script: vaultLockScript,
    funding_lock_script_cell_deps: config.vault.cellDeps.map((dep) => ({
      out_point: { tx_hash: dep.txHash, index: `0x${dep.index.toString(16)}` },
      dep_type: dep.depType,
    })),
    // Fiber's default fee estimate assumes a standard-size witness; the
    // vault's is 1 byte larger, which live-tested as a mempool rejection
    // short by exactly 1 shannon. 2000 shannons/KW (double CKB's network
    // minimum of 1000) comfortably clears that margin. See channel-rpc.ts.
    funding_fee_rate: "0x7d0", // 2000
  });
  session.channelId = channel_id;
  persist(session, config); // the channel id IS the recovery handle - never hold it only in memory
  progress(`Channel ${channel_id.slice(0, 10)}... created; signing funding tx with the session key...`);

  const signedTx = await signVaultFundingTx({
    ckbRpcUrl: config.ckbRpcUrl,
    unsignedTx: unsigned_funding_tx,
    vault: config.vault,
    pathFlag: 1, // session path
    privateKeyHex: config.sessionPrivateKey,
  });
  progress("Submitting signed funding tx to the node...");
  await submitSignedFundingTx(config.nodeUrl, channel_id, signedTx);

  const startedAt = Date.now();
  const deadline = startedAt + CHANNEL_READY_TIMEOUT_MS;
  let lastReportedState = "";
  while (Date.now() < deadline) {
    const channels = await listChannels(config.nodeUrl, config.peerPubkey);
    const channel = channels.find((c) => c.channel_id === channel_id);
    if (channel?.state.state_name === "ChannelReady") {
      progress(`Channel ready after ${Math.round((Date.now() - startedAt) / 1000)}s.`);
      session.status = "open";
      persist(session, config);
      return session;
    }
    const state = channel?.state.state_name ?? "(negotiating)";
    if (state !== lastReportedState) {
      progress(`Waiting for channel: ${state}...`);
      lastReportedState = state;
    }
    await sleep(CHANNEL_READY_POLL_INTERVAL_MS);
  }
  // Left as "pending" rather than thrown - the channel may still complete
  // shortly after this returns, and pay() already tolerates "pending".
  progress(`Channel not ready after ${Math.round(CHANNEL_READY_TIMEOUT_MS / 1000)}s - leaving session pending.`);
  return session;
}

export interface ResumeSessionParams {
  sessionId: string;
  channelId: string;
  cap: bigint;
  spent: bigint;
  expiresAt: number;
  nodeUrl: string;
  peerPubkey: string;
  /** The vault's 78-byte args hex - closeSession reads the owner hash from it. */
  vaultArgs: string;
}

/**
 * Rebuilds the in-memory state for ONE session whose channel is already open
 * (e.g. after a page reload), for callers that manage their own persistence.
 * The channel itself lives on the Fiber node, so only the client-side
 * bookkeeping - the session record, its payment queue, and the minimal
 * config closeSession needs - has to be reconstructed. No keys are required:
 * pay() and closeSession() don't use them.
 *
 * The caller is responsible for verifying the channel is still ChannelReady
 * (and unexpired) before calling this. Prefer `resumeSessions()`, which does
 * that reconciliation itself from the store's records and also surfaces
 * dead/stuck sessions for abandonSession() instead of silently dropping
 * their recovery handles.
 */
export function resumeSession(params: ResumeSessionParams): Session {
  const session: Session = {
    id: params.sessionId,
    cap: params.cap,
    spent: params.spent,
    expiresAt: params.expiresAt,
    nodeUrl: params.nodeUrl,
    channelId: params.channelId,
    status: "open",
  };
  sessions.set(session.id, session);
  queues.set(
    session.id,
    new PaymentQueue({
      nodeUrl: params.nodeUrl,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      maxWaitTimeoutMs: DEFAULT_MAX_WAIT_TIMEOUT_MS,
    } satisfies QueueConfig),
  );
  // Only vault.args, peerPubkey and nodeUrl are read by closeSession; the
  // vault code hash / cell deps are placeholders (never used on the
  // resume/close path).
  const endpoints: SessionEndpoints = {
    nodeUrl: params.nodeUrl,
    ckbRpcUrl: "",
    peerPubkey: params.peerPubkey,
    vault: { codeHash: "", hashType: "data2", args: params.vaultArgs, cellDeps: [] },
  };
  configs.set(session.id, endpoints);
  // Bridge into the store so both resume paths share one source of truth -
  // a session resumed this way is recoverable again after the NEXT reload.
  persist(session, endpoints);
  return session;
}

function getSessionOrThrow(sessionId: string): Session {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new Error(`Unknown session: ${sessionId}`);
  }
  return session;
}

/**
 * Decodes the invoice via the node's `parse_invoice` RPC to get its amount
 * for cap-checking. Fails closed (throws) on an invoice with no fixed
 * amount - Fikey's cap guarantee can't be enforced against an unpriced spend.
 */
async function invoiceCost(nodeUrl: string, invoice: string): Promise<bigint> {
  const parsed = await parseInvoice(nodeUrl, invoice);
  if (parsed.amount === null) {
    throw new Error("Invoice has no fixed amount - cannot enforce session cap against it");
  }
  return BigInt(parsed.amount);
}

export async function pay(sessionId: string, invoice: string): Promise<PaymentResult> {
  const session = getSessionOrThrow(sessionId);

  if (session.status !== "open" && session.status !== "pending") {
    throw new Error(`Session ${sessionId} is not payable (status: ${session.status})`);
  }
  if (Date.now() >= session.expiresAt) {
    session.status = "expired";
    throw new Error(`Session ${sessionId} has expired`);
  }

  const cost = await invoiceCost(session.nodeUrl, invoice);
  if (session.spent + cost > session.cap) {
    throw new Error(`Session ${sessionId} budget exceeded: cap=${session.cap} spent=${session.spent} cost=${cost}`);
  }

  const queue = queues.get(sessionId);
  if (!queue) {
    throw new Error(`No payment queue for session: ${sessionId}`);
  }

  const result = await queue.enqueue(invoice);
  if (result.status === "Success") {
    session.spent += cost;
    const endpoints = configs.get(sessionId);
    if (endpoints) persist(session, endpoints);
  }
  return result;
}

/**
 * Cooperatively closes the session's channel via `shutdown_channel`,
 * settling the channel balance to the OWNER's standard
 * secp256k1_blake160_sighash_all address (args = the owner pubkey hash
 * already committed in the vault args) - fnn only supports that lock as a
 * close_script for now. Polls `list_channels` (include_closed) until the
 * channel reaches `Closed`, then marks the session closed. Throws on
 * timeout rather than lying about the close having completed.
 */
export async function closeSession(sessionId: string, onProgress?: (message: string) => void): Promise<void> {
  const session = getSessionOrThrow(sessionId);
  const progress = onProgress ?? (() => {});

  if (!session.channelId) {
    // Nothing ever reached the chain - just tear down local state.
    session.status = "closed";
    queues.delete(sessionId);
    configs.delete(sessionId);
    store.remove(sessionId);
    return;
  }

  const config = configs.get(sessionId);
  if (!config) {
    throw new Error(`No stored config for session: ${sessionId}`);
  }
  const { ownerAuthHash } = parseVaultArgs(config.vault.args);

  progress("Requesting cooperative shutdown (settling to the owner's address)...");
  await shutdownChannel(session.nodeUrl, {
    channel_id: session.channelId,
    close_script: {
      code_hash: SECP256K1_BLAKE160_CODE_HASH,
      hash_type: "type",
      args: ownerAuthHash,
    },
    fee_rate: "0x3e8", // 1000 shannons/KW - the close tx has standard-size witnesses (signed by the nodes' own funding lock, not the vault)
  });

  const startedAt = Date.now();
  const deadline = startedAt + CHANNEL_CLOSED_TIMEOUT_MS;
  let lastReportedState = "";
  while (Date.now() < deadline) {
    const channels = await listChannels(session.nodeUrl, config.peerPubkey, true);
    const channel = channels.find((c) => c.channel_id === session.channelId);
    if (channel?.state.state_name === "Closed") {
      progress(`Settlement confirmed after ${Math.round((Date.now() - startedAt) / 1000)}s.`);
      session.status = "closed";
      queues.delete(sessionId);
      configs.delete(sessionId);
      store.remove(sessionId); // settled on-chain - nothing left to recover
      return;
    }
    const state = channel?.state.state_name ?? "(unknown)";
    if (state !== lastReportedState) {
      progress(`Waiting for settlement: ${state}...`);
      lastReportedState = state;
    }
    await sleep(CHANNEL_CLOSED_POLL_INTERVAL_MS);
  }
  throw new Error(
    `Channel ${session.channelId} did not reach Closed within ${CHANNEL_CLOSED_TIMEOUT_MS}ms (session left as-is)`,
  );
}

export function getStatus(sessionId: string): SessionStatus {
  const session = getSessionOrThrow(sessionId);
  return {
    remainingBudget: session.cap - session.spent,
    expiresAt: session.expiresAt,
    channelState: session.status,
  };
}

// ---------------------------------------------------------------------------
// Recovery - rebuilding sessions the page lost (see store.ts for why)
// ---------------------------------------------------------------------------

export interface ResumeReport {
  /** Channel is live (ChannelReady) - payable exactly as before the reload. */
  resumed: Session[];
  /** Channel found but still negotiating/shutting down - recovered, not yet payable. */
  pending: Session[];
  /** Channel gone from list_channels, or the crash predated a channel id - only abandonSession() applies. */
  stale: Session[];
  /** Sessions whose channel reached Closed while we were away - records dropped. */
  closed: string[];
  /** Records whose node couldn't be queried - left in the store untouched for a later pass. */
  unreachable: string[];
}

/**
 * Rebuilds sessions from the store, reconciling each against `list_channels`
 * - the channel state on the node is the ground truth (same principle as the
 * payment poll loop: never trust a client-side copy over the node). Call once
 * at keychain boot, after setSessionStore(). Idempotent; sessions already
 * live in this runtime are skipped.
 *
 * The session private key is NOT restored (it was never persisted) - resumed
 * sessions can pay and close, which are node RPCs, but never fund again.
 */
export async function resumeSessions(): Promise<ResumeReport> {
  const report: ResumeReport = { resumed: [], pending: [], stale: [], closed: [], unreachable: [] };
  // One list_channels per (node, peer) even with several records against it.
  const channelsByPeer = new Map<string, Awaited<ReturnType<typeof listChannels>> | null>();

  for (const record of store.list()) {
    if (sessions.has(record.id)) continue;
    if (record.status === "closed") {
      store.remove(record.id);
      continue;
    }

    const { cap, expiryMs } = parseVaultArgs(record.vault.args);
    const session: Session = {
      id: record.id,
      cap,
      spent: BigInt(record.spent),
      expiresAt: expiryMs,
      nodeUrl: record.nodeUrl,
      channelId: record.channelId,
      status: "stale",
    };
    const endpoints: SessionEndpoints = {
      nodeUrl: record.nodeUrl,
      ckbRpcUrl: record.ckbRpcUrl,
      peerPubkey: record.peerPubkey,
      vault: record.vault,
    };

    if (record.channelId) {
      const cacheKey = `${record.nodeUrl}|${record.peerPubkey}`;
      if (!channelsByPeer.has(cacheKey)) {
        channelsByPeer.set(cacheKey, await listChannels(record.nodeUrl, record.peerPubkey, true).catch(() => null));
      }
      const channels = channelsByPeer.get(cacheKey);
      if (channels === null || channels === undefined) {
        // Node unreachable: can't distinguish live from gone - do NOT guess.
        // The record stays as-is; a later resumeSessions() pass retries.
        report.unreachable.push(record.id);
        continue;
      }
      const state = channels.find((c) => c.channel_id === record.channelId)?.state.state_name;
      if (state === "Closed") {
        store.remove(record.id);
        report.closed.push(record.id);
        continue;
      }
      if (state === "ChannelReady") session.status = "open";
      else if (state !== undefined) session.status = "pending";
      // undefined (not in list even with include_closed) stays "stale"
    }
    // No channelId: the crash predated open_channel_with_external_funding
    // returning - nothing addressable on-chain is known, stays "stale". Any
    // reservation the aborted attempt left on the node self-cleans via fnn's
    // "Abort funding on timeout" (docs/RESEARCH.md, operational learnings).

    sessions.set(session.id, session);
    configs.set(session.id, endpoints);
    if (session.status === "open" || session.status === "pending") {
      queues.set(
        session.id,
        new PaymentQueue({
          nodeUrl: record.nodeUrl,
          pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
          maxWaitTimeoutMs: DEFAULT_MAX_WAIT_TIMEOUT_MS,
        } satisfies QueueConfig),
      );
    }
    persist(session, endpoints);
    if (session.status === "open") report.resumed.push(session);
    else if (session.status === "pending") report.pending.push(session);
    else report.stale.push(session);
  }
  return report;
}

/**
 * Clears a stuck or lost channel attempt: abandon_channel on the initiator
 * node (the reservation there is what blocks future opens from the same
 * vault - "capacity not enough" with the cell still live, see
 * docs/RESEARCH.md), optionally on the peer too (its reservation survives an
 * initiator-side abandon; pass the peer's RPC URL when reachable, e.g. the
 * relay's /rpc-receiver path). NOT for live channels: an "open" session
 * settles cooperatively via closeSession().
 *
 * Fails closed on ambiguity: if abandon_channel errors AND the channel still
 * shows in list_channels, the record is kept and the error rethrown - a
 * recovery handle is never dropped while the node still knows the channel.
 */
export async function abandonSession(sessionId: string, opts?: { peerNodeUrl?: string }): Promise<void> {
  const session = getSessionOrThrow(sessionId);
  if (session.status === "open") {
    throw new Error(`Session ${sessionId} has a live channel - use closeSession() to settle it`);
  }
  const endpoints = configs.get(sessionId);

  if (session.channelId && endpoints) {
    try {
      await abandonChannel(session.nodeUrl, session.channelId);
    } catch (error) {
      const channels = await listChannels(session.nodeUrl, endpoints.peerPubkey, true).catch(() => null);
      const stillKnown = channels?.some((c) => c.channel_id === session.channelId) ?? true;
      if (stillKnown) throw error; // don't drop the handle while the node still tracks the channel
    }
    if (opts?.peerNodeUrl) {
      // Best-effort: the peer's copy self-cleans on timeout anyway.
      await abandonChannel(opts.peerNodeUrl, session.channelId).catch(() => {});
    }
  }

  session.status = "closed";
  queues.delete(sessionId);
  configs.delete(sessionId);
  store.remove(sessionId);
}

/**
 * Reconciles one session's status against the node before reporting it -
 * getStatus() alone echoes the in-memory copy, which goes stale the moment
 * the channel closes remotely (force-close, peer-initiated shutdown).
 * Channel state on the node wins; a channel that vanished entirely marks the
 * session "stale" (recoverable only via abandonSession).
 */
export async function syncSession(sessionId: string): Promise<SessionStatus> {
  const session = getSessionOrThrow(sessionId);
  const endpoints = configs.get(sessionId);
  if (session.channelId && endpoints && session.status !== "closed") {
    const channels = await listChannels(session.nodeUrl, endpoints.peerPubkey, true);
    const state = channels.find((c) => c.channel_id === session.channelId)?.state.state_name;
    if (state === "ChannelReady") session.status = "open";
    else if (state === "Closed") {
      session.status = "closed";
      queues.delete(sessionId);
      configs.delete(sessionId);
      store.remove(sessionId);
      return getStatus(sessionId);
    } else if (state === undefined) session.status = "stale";
    // any other state: negotiation/shutdown in progress - report as pending
    else session.status = "pending";
    persist(session, endpoints);
  }
  return getStatus(sessionId);
}
