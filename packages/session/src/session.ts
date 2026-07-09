import { parseInvoice, PaymentQueue } from "@fikey/queue";
import type { PaymentResult, QueueConfig } from "@fikey/queue";
import type { Session, SessionConfig, SessionStatus } from "./types.js";

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_MAX_WAIT_TIMEOUT_MS = 30_000;

const sessions = new Map<string, Session>();
const queues = new Map<string, PaymentQueue>();

function randomSessionId(): string {
  return `sess_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/**
 * TODO(research): should call `open_channel_with_external_funding` against a
 * vault-script-locked output (see docs/RESEARCH.md - untested whether that
 * RPC accepts a custom lock script). For now this is a STUB: it creates a
 * local Session record with a mocked pending channel and does not touch the
 * network.
 */
export async function createSession(config: SessionConfig): Promise<Session> {
  const session: Session = {
    id: randomSessionId(),
    cap: config.cap,
    spent: 0n,
    expiresAt: config.expiresAt,
    nodeUrl: config.nodeUrl,
    channelId: undefined, // TODO: set once open_channel_with_external_funding returns a real channel id
    status: "pending",
  };

  sessions.set(session.id, session);
  queues.set(
    session.id,
    new PaymentQueue({
      nodeUrl: config.nodeUrl,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      maxWaitTimeoutMs: DEFAULT_MAX_WAIT_TIMEOUT_MS,
    } satisfies QueueConfig),
  );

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
 * TODO(research): should call `shutdown_channel` and poll until the
 * settlement transaction confirms on-chain, returning funds to the vault
 * (owner path). For now this is a STUB that just marks the session closed
 * locally.
 */
export async function closeSession(sessionId: string): Promise<void> {
  const session = getSessionOrThrow(sessionId);
  session.status = "closed";
  queues.delete(sessionId);
}

export function getStatus(sessionId: string): SessionStatus {
  const session = getSessionOrThrow(sessionId);
  return {
    remainingBudget: session.cap - session.spent,
    expiresAt: session.expiresAt,
    channelState: session.status,
  };
}
