import { parseInvoice, PaymentQueue } from "@fikey/queue";
import type { PaymentResult, QueueConfig } from "@fikey/queue";
import {
  openChannelWithExternalFunding,
  listChannels,
  shutdownChannel,
  submitSignedFundingTx,
} from "./channel-rpc.js";
import { parseVaultArgs, signVaultFundingTx } from "./vault.js";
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
// closeSession needs the vault args (owner pubkey hash) and peer pubkey
// from the original config; keyed the same way as `sessions`/`queues`.
const configs = new Map<string, SessionConfig>();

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
 * Rebuilds the in-memory state for a session whose channel is already open
 * (e.g. after a page reload). The channel itself lives on the Fiber node, so
 * only the client-side bookkeeping - the session record, its payment queue,
 * and the minimal config closeSession needs - has to be reconstructed. No
 * keys are required: pay() and closeSession() don't use them.
 *
 * The caller is responsible for verifying the channel is still ChannelReady
 * (and unexpired) before calling this.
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
  // rest are placeholders (never used on the resume/close path).
  configs.set(session.id, {
    nodeUrl: params.nodeUrl,
    ckbRpcUrl: "",
    peerPubkey: params.peerPubkey,
    sessionPrivateKey: "",
    fundingAmount: 0n,
    vault: { codeHash: "", hashType: "data2", args: params.vaultArgs, cellDeps: [] },
  });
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
