/**
 * Behavioral tests for the session durability/recovery layer, run against the
 * BUILT package (pnpm build first) with a stubbed global fetch standing in
 * for both the Fiber node and the CKB RPC - no live node needed, but the
 * whole real pipeline runs: createSession's vault-group sighash + signature,
 * the payment queue, write-through persistence, resume-after-"reload", stale
 * detection, abandon semantics (including the fail-closed branch), and
 * remote-close reconciliation.
 *
 *   pnpm --filter @fikey/session build && node --test packages/session/test/
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  createSession, pay, closeSession, getStatus,
  setSessionStore, resumeSessions, abandonSession, syncSession,
  MemorySessionStore, WebStorageSessionStore,
} from "../dist/index.js";

// --- the vault under test ----------------------------------------------------

const VAULT_CODE_HASH = "0x" + "cc".repeat(32);

/** 78-byte VaultArgs per packages/vault-script/src/args.rs (matches vault.ts
 *  parseVaultArgs offsets: version, [alg_id, hash20] x2, cap u128 LE, expiry u64 LE). */
function vaultArgs({ capShannons, expiryMs }) {
  const buf = new Uint8Array(78);
  buf[0] = 0; // version
  buf[1] = 0; // owner algorithm_id (ckb-auth 0)
  buf.fill(0xaa, 2, 22); // owner pubkey hash
  buf[22] = 0; // session algorithm_id
  buf.fill(0xbb, 23, 43); // session pubkey hash
  let cap = capShannons;
  for (let i = 0; i < 16; i++) { buf[43 + i] = Number(cap & 0xffn); cap >>= 8n; }
  let exp = expiryMs;
  for (let i = 0; i < 8; i++) { buf[59 + i] = Number(exp & 0xffn); exp >>= 8n; }
  return "0x" + [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const FUTURE = BigInt(Date.now() + 3_600_000);
const ARGS = vaultArgs({ capShannons: 30_000_000_000n, expiryMs: FUTURE });
const VAULT_LOCK = { code_hash: VAULT_CODE_HASH, hash_type: "data2", args: ARGS };

const CONFIG = {
  nodeUrl: "http://node1.test",
  ckbRpcUrl: "http://ckb.test",
  peerPubkey: "02peer",
  sessionPrivateKey: "0x" + "11".repeat(32),
  vault: {
    codeHash: VAULT_CODE_HASH,
    hashType: "data2",
    args: ARGS,
    cellDeps: [{ txHash: "0x" + "dd".repeat(32), index: 0, depType: "code" }],
  },
  fundingAmount: 25_000_000_000n,
};

// The unsigned funding tx the fake node hands back: one vault input (resolved
// through the stubbed CKB RPC below) so signVaultFundingTx runs its real
// group-sighash + signing path end-to-end.
const VAULT_PREV_TX = "0x" + "ee".repeat(32);
const UNSIGNED_FUNDING_TX = {
  version: "0x0",
  cell_deps: [],
  header_deps: [],
  inputs: [{ previous_output: { tx_hash: VAULT_PREV_TX, index: "0x0" }, since: "0x0" }],
  outputs: [{ capacity: "0x5d21dba00", lock: VAULT_LOCK, type: null }],
  outputs_data: ["0x"],
  witnesses: ["0x"],
};

// --- a scriptable fake node behind global fetch ------------------------------

const node = {
  channels: [], // [{ channel_id, state: { state_name } }]
  abandonCalls: [],
  abandonError: null,
};

globalThis.fetch = async (_url, init) => {
  const { method, params, id } = JSON.parse(init.body);
  const reply = (result) => new Response(JSON.stringify({ id, jsonrpc: "2.0", result }));
  const fail = (message) => new Response(JSON.stringify({ id, jsonrpc: "2.0", error: { code: -1, message } }));
  switch (method) {
    // Fiber node
    case "open_channel_with_external_funding":
      return reply({ channel_id: "0xchan1", unsigned_funding_tx: UNSIGNED_FUNDING_TX });
    case "submit_signed_funding_tx":
      return reply({ channel_id: "0xchan1", funding_tx_hash: "0xf00d" });
    case "list_channels":
      return reply({ channels: node.channels });
    case "shutdown_channel":
      return reply(null);
    case "abandon_channel":
      node.abandonCalls.push(params[0].channel_id);
      return node.abandonError ? fail(node.abandonError) : reply(null);
    case "parse_invoice":
      return reply({ invoice: { amount: "0x5f5e100" } }); // 1 CKB
    case "send_payment":
    case "get_payment":
      return reply({ payment_hash: "0xpay1", status: "Success", created_at: "0x0", last_updated_at: "0x0", failed_error: null, fee: "0x0" });
    // CKB RPC (vault input resolution inside signVaultFundingTx)
    case "get_transaction":
      return reply({
        transaction: {
          version: "0x0", cell_deps: [], header_deps: [],
          inputs: [{ previous_output: { tx_hash: "0x" + "00".repeat(32), index: "0x0" }, since: "0x0" }],
          outputs: [{ capacity: "0x9502f9000", lock: VAULT_LOCK, type: null }],
          outputs_data: ["0x"], witnesses: [],
          hash: VAULT_PREV_TX,
        },
        tx_status: { status: "committed", block_hash: "0x" + "01".repeat(32) },
      });
    case "get_live_cell":
      return reply({
        status: "live",
        cell: { output: { capacity: "0x9502f9000", lock: VAULT_LOCK, type: null }, data: { content: "0x", hash: "0x" + "00".repeat(32) } },
      });
    default:
      return fail(`unstubbed method ${method}`);
  }
};

// A single storage blob shared across simulated "page loads".
const blob = new Map();
const fakeLocalStorage = {
  getItem: (k) => blob.get(k) ?? null,
  setItem: (k, v) => void blob.set(k, v),
  removeItem: (k) => void blob.delete(k),
};
const STORAGE_KEY = "fikey.sessions.v1";
const records = () => JSON.parse(blob.get(STORAGE_KEY) ?? "[]");

beforeEach(() => {
  blob.clear();
  node.channels = [];
  node.abandonCalls = [];
  node.abandonError = null;
});

// createSession's ready-poll needs the channel visible; script it up front.
async function openSession() {
  node.channels = [{ channel_id: "0xchan1", state: { state_name: "ChannelReady" } }];
  const session = await createSession(CONFIG);
  assert.equal(session.status, "open");
  return session;
}

/** Simulate losing the JS runtime: rewrite the persisted record under a new id
 *  this runtime's in-memory maps have never seen. */
function simulateReload() {
  const all = records();
  assert.equal(all.length, 1);
  const lostId = `${all[0].id}_prev_page`;
  all[0].id = lostId;
  blob.set(STORAGE_KEY, JSON.stringify(all));
  return lostId;
}

test("write-through: an open session's record survives with channelId and spent", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  const session = await openSession();

  const paid = await pay(session.id, "fibt-test-invoice");
  assert.equal(paid.status, "Success");

  const [record] = records();
  assert.equal(record.channelId, "0xchan1");
  assert.equal(record.status, "open");
  assert.equal(record.spent, "100000000"); // the parsed invoice amount
  assert.equal(record.peerPubkey, CONFIG.peerPubkey);
  assert.ok(!JSON.stringify(record).includes(CONFIG.sessionPrivateKey.slice(2)), "session key must never be persisted");
});

test("resume after reload: live channel comes back payable and closable, spent intact", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  const session = await openSession();
  await pay(session.id, "fibt-test-invoice");

  // Same runtime, nothing lost: resume finds nothing to do.
  const noop = await resumeSessions();
  assert.equal(noop.resumed.length + noop.pending.length + noop.stale.length, 0);

  const lostId = simulateReload();
  const report = await resumeSessions();
  assert.equal(report.resumed.length, 1);
  const resumed = report.resumed[0];
  assert.equal(resumed.id, lostId);
  assert.equal(resumed.channelId, "0xchan1");
  assert.equal(resumed.spent, 100000000n);
  assert.equal(getStatus(lostId).channelState, "open");

  // payable + closable WITHOUT the session private key (never persisted)
  const paid = await pay(lostId, "fibt-test-invoice");
  assert.equal(paid.status, "Success");
  node.channels = [{ channel_id: "0xchan1", state: { state_name: "Closed" } }];
  await closeSession(lostId);
  assert.equal(records().some((r) => r.id === lostId), false, "settled session leaves no record");
});

test("resume: channel closed while away -> record dropped, reported closed", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  await openSession();
  const lostId = simulateReload();

  node.channels = [{ channel_id: "0xchan1", state: { state_name: "Closed" } }];
  const report = await resumeSessions();
  assert.deepEqual(report.closed, [lostId]);
  assert.equal(records().length, 0);
});

test("resume: vanished channel -> stale; abandon clears initiator + peer + record", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  await openSession();
  const lostId = simulateReload();

  node.channels = []; // node no longer lists the channel at all
  const report = await resumeSessions();
  assert.equal(report.stale.length, 1);
  assert.equal(getStatus(lostId).channelState, "stale");
  await assert.rejects(pay(lostId, "fibt-x"), /not payable/);

  await abandonSession(lostId, { peerNodeUrl: "http://node2.test" });
  assert.deepEqual(node.abandonCalls, ["0xchan1", "0xchan1"]); // initiator + peer
  assert.equal(records().length, 0);
  assert.equal(getStatus(lostId).channelState, "closed");
});

test("resume: node unreachable -> record untouched, reported unreachable", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  await openSession();
  const lostId = simulateReload();

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("ECONNREFUSED"); };
  try {
    const report = await resumeSessions();
    assert.deepEqual(report.unreachable, [lostId]);
    assert.equal(records().length, 1, "record must survive an unreachable node");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("abandon fails closed: node still tracks the channel -> record kept, error thrown", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  await openSession();
  const lostId = simulateReload();

  node.channels = [];
  await resumeSessions();

  // abandon_channel errors while list_channels STILL shows the channel
  node.abandonError = "some transient node error";
  node.channels = [{ channel_id: "0xchan1", state: { state_name: "NegotiatingFunding" } }];
  await assert.rejects(abandonSession(lostId), /transient node error/);
  assert.equal(records().length, 1, "recovery handle must not be dropped");
});

test("abandon of an open session is refused - settle instead", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  const session = await openSession();
  await assert.rejects(abandonSession(session.id), /use closeSession/);
});

test("syncSession: remote close is detected and the record dropped", async () => {
  setSessionStore(new WebStorageSessionStore(fakeLocalStorage));
  const session = await openSession();
  assert.equal(getStatus(session.id).channelState, "open"); // in-memory copy

  node.channels = [{ channel_id: "0xchan1", state: { state_name: "Closed" } }]; // closed remotely
  const status = await syncSession(session.id);
  assert.equal(status.channelState, "closed");
  assert.equal(records().length, 0);
});

test("MemorySessionStore default writes nothing to web storage", async () => {
  setSessionStore(new MemorySessionStore());
  await openSession();
  assert.equal(blob.has(STORAGE_KEY), false);
});
