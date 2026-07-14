/**
 * Fikey relay - the one small always-on service behind the product demo.
 *
 * Responsibilities:
 *  1. Whitelisted JSON-RPC proxying: the browser only ever talks to this
 *     relay, never to a Fiber node directly. A raw fnn RPC endpoint controls
 *     the node's funds and channels, so exposing it publicly would be
 *     reckless - each upstream gets an explicit method allowlist instead.
 *       POST /rpc          -> payer Fiber node   (node1)
 *       POST /rpc-receiver -> receiver Fiber node (node2, invoice creation)
 *       POST /ckb-rpc      -> CKB L1 gateway      (read-only methods)
 *  2. Vault provisioning ("demo faucet"): POST /api/provision-vault creates
 *     and funds a real on-chain vault whose args commit the CALLER's owner
 *     and session pubkey hashes - so every demo visitor gets their own
 *     genuinely non-custodial vault, paid for by the operator's testnet
 *     faucet key. Never deploy with a mainnet key here.
 *  3. Static hosting of the built game app (optional, production mode).
 *
 * Config via env:
 *   PORT (default 8790)
 *   FIBER_NODE_URL (default http://127.0.0.1:8227)
 *   FIBER_RECEIVER_URL (default http://127.0.0.1:8237)
 *   CKB_RPC_URL (default https://testnet.ckbapp.dev/)
 *   FAUCET_KEY_FILE - path to a file whose first line is the faucet's
 *     0x-prefixed secp256k1 private key (testnet only!)
 *   VAULT_CODE_HASH / VAULT_DEPLOY_TX / CKB_AUTH_DEPLOY_TX - the deployed
 *     vault-script + ckb-auth cells (defaults = current testnet deployment,
 *     see docs/EXECUTION_PLAN.md Phase 3 item 2)
 *   APP_DIST - path to the built game app to serve statically (optional)
 *   WALLET_DIST - path to the built keychain (apps/wallet, built with base
 *     /wallet/) served under /wallet on this same origin (optional)
 *   HOST - bind address (default all interfaces; set 127.0.0.1 behind a
 *     reverse proxy)
 */

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { ccc } from "@ckb-ccc/core";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT ?? 8790);
const FIBER_NODE_URL = process.env.FIBER_NODE_URL ?? "http://127.0.0.1:8227";
const FIBER_RECEIVER_URL = process.env.FIBER_RECEIVER_URL ?? "http://127.0.0.1:8237";
const CKB_RPC_URL = process.env.CKB_RPC_URL ?? "https://testnet.ckbapp.dev/";
const APP_DIST = process.env.APP_DIST;
const WALLET_DIST = process.env.WALLET_DIST;
const HOST = process.env.HOST;

const VAULT_CODE_HASH =
  process.env.VAULT_CODE_HASH ?? "0x55b94fe60af6576e0ccf168dfe3721436eb384aefe18a9c23708f00d8148c32c";
const VAULT_DEPLOY_TX =
  process.env.VAULT_DEPLOY_TX ?? "0x3ada53ced9686aa4a297dc55b1750b685d312c5c6de455e1ecd6bfa002b57b27";
const CKB_AUTH_DEPLOY_TX =
  process.env.CKB_AUTH_DEPLOY_TX ?? "0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7";

function loadFaucetKey(): string | undefined {
  const file = process.env.FAUCET_KEY_FILE;
  if (!file) return undefined;
  const raw = readFileSync(file, "utf8").trim().split("\n")[0].trim();
  return raw.startsWith("0x") ? raw : `0x${raw}`;
}
const FAUCET_KEY = loadFaucetKey();

// Faucet guardrails - a public testnet demo endpoint, not a real faucet.
const FAUCET_VAULT_CAPACITY_CKB = 400n;
const FAUCET_MAX_CAP_SHANNONS = 30_000_000_000n; // 300 CKB
const FAUCET_COOLDOWN_MS = 60_000;
const TOPUP_DEFAULT_CKB = 450n;
const TOPUP_MAX_CKB = 600n;
const lastProvisionByIp = new Map<string, number>();
const lastTopupByIp = new Map<string, number>();

// ---------------------------------------------------------------------------
// RPC method allowlists
// ---------------------------------------------------------------------------

const NODE_METHODS = new Set([
  // channel lifecycle (createSession/closeSession)
  "open_channel_with_external_funding",
  "submit_signed_funding_tx",
  "list_channels",
  "shutdown_channel",
  "abandon_channel",
  // payments (pay/queue)
  "send_payment",
  "get_payment",
  "parse_invoice",
]);

const RECEIVER_METHODS = new Set([
  "new_invoice",
  "parse_invoice",
  // Recovery: a stuck channel open reserves funding cells on BOTH nodes
  // independently (docs/RESEARCH.md, operational learnings), and the
  // receiver's reservation survives an initiator-side abandon. Letting the
  // wallet clear the peer-side copy of its own stuck channel only ever
  // releases a reservation - it grants no authority over this node's funds.
  "abandon_channel",
]);

// L1 methods. Mostly read-only (funding-tx input resolution + settlement
// checks); send_transaction is included so the wallet can broadcast the
// owner-signed vault-creation tx. send_transaction is a public, permissionless
// mempool submission - unlike the Fiber node RPC, it grants no privilege over
// the relay operator's funds, so exposing it is safe.
const CKB_METHODS = new Set([
  "get_live_cell",
  "get_cells",
  "get_cells_capacity",
  "get_transaction",
  "get_tip_header",
  "get_header",
  "get_header_by_number",
  "get_block",
  "get_block_by_number",
  "get_tip_block_number",
  "get_blockchain_info",
  "get_indexer_tip",
  "get_fee_rate_statistics",
  "estimate_cycles",
  "send_transaction",
  "test_tx_pool_accept",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function send(res: ServerResponse, status: number, body: unknown, contentType = "application/json"): void {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": contentType,
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function methodsOf(parsed: unknown): string[] {
  if (Array.isArray(parsed)) return parsed.map((entry) => String((entry as { method?: unknown })?.method ?? ""));
  return [String((parsed as { method?: unknown })?.method ?? "")];
}

async function proxyRpc(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: string,
  allowlist: Set<string>,
): Promise<void> {
  const body = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    send(res, 400, { error: "invalid JSON" });
    return;
  }
  const methods = methodsOf(parsed);
  const denied = methods.filter((method) => !allowlist.has(method));
  if (denied.length > 0) {
    send(res, 403, { error: `method not allowed: ${denied.join(", ")}` });
    return;
  }
  try {
    const response = await fetch(upstream, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    send(res, response.status, await response.text());
  } catch (error) {
    send(res, 502, { error: `upstream unreachable: ${(error as Error).message}` });
  }
}

// ---------------------------------------------------------------------------
// Vault provisioning (demo faucet)
// ---------------------------------------------------------------------------

/** 78-byte VaultArgs per packages/vault-script/src/args.rs. */
function buildVaultArgs(ownerHash20: string, sessionHash20: string, cap: bigint, expiryMs: bigint): string {
  const parts = [
    new Uint8Array([0]), // version
    new Uint8Array([0]), // owner algorithm id (Ckb)
    ccc.bytesFrom(ownerHash20),
    new Uint8Array([0]), // session algorithm id (Ckb)
    ccc.bytesFrom(sessionHash20),
    ccc.numLeToBytes(cap, 16),
    ccc.numLeToBytes(expiryMs, 8),
    new Uint8Array(11), // reserved
  ];
  const buf = ccc.bytesConcat(...parts);
  if (buf.length !== 78) throw new Error(`expected 78-byte args, got ${buf.length}`);
  return ccc.hexFrom(buf);
}

interface ProvisionRequest {
  ownerPubkeyHash: string;
  sessionPubkeyHash: string;
  capShannons: string;
  expiryMs: string;
}

function isHash20(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value);
}

async function provisionVault(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!FAUCET_KEY) {
    send(res, 503, { error: "faucet not configured (FAUCET_KEY_FILE unset)" });
    return;
  }

  const ip = req.socket.remoteAddress ?? "unknown";
  const last = lastProvisionByIp.get(ip) ?? 0;
  if (Date.now() - last < FAUCET_COOLDOWN_MS) {
    send(res, 429, { error: "one vault per minute per IP - try again shortly" });
    return;
  }

  let body: ProvisionRequest;
  try {
    body = JSON.parse(await readBody(req)) as ProvisionRequest;
  } catch {
    send(res, 400, { error: "invalid JSON" });
    return;
  }
  if (!isHash20(body.ownerPubkeyHash) || !isHash20(body.sessionPubkeyHash)) {
    send(res, 400, { error: "ownerPubkeyHash and sessionPubkeyHash must be 20-byte hex" });
    return;
  }
  let cap: bigint;
  let expiryMs: bigint;
  try {
    cap = BigInt(body.capShannons);
    expiryMs = BigInt(body.expiryMs);
  } catch {
    send(res, 400, { error: "capShannons and expiryMs must be numeric strings" });
    return;
  }
  if (cap <= 0n || cap > FAUCET_MAX_CAP_SHANNONS) {
    send(res, 400, { error: `cap must be within (0, ${FAUCET_MAX_CAP_SHANNONS}] shannons` });
    return;
  }
  if (expiryMs <= BigInt(Date.now())) {
    send(res, 400, { error: "expiryMs must be in the future" });
    return;
  }

  const args = buildVaultArgs(body.ownerPubkeyHash, body.sessionPubkeyHash, cap, expiryMs);
  const vaultLock = { codeHash: VAULT_CODE_HASH, hashType: "data2" as const, args };

  try {
    const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
    const signer = new ccc.SignerCkbPrivateKey(client, FAUCET_KEY);
    const tx = ccc.Transaction.from({
      outputs: [{ lock: vaultLock, capacity: ccc.fixedPointFrom(FAUCET_VAULT_CAPACITY_CKB.toString(), 8) }],
    });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);
    const txHash = await signer.sendTransaction(tx);
    lastProvisionByIp.set(ip, Date.now());
    await client.waitTransaction(txHash);

    send(res, 200, {
      fundTxHash: txHash,
      capacityCkb: FAUCET_VAULT_CAPACITY_CKB.toString(),
      vault: {
        codeHash: VAULT_CODE_HASH,
        hashType: "data2",
        args,
        cellDeps: [
          { txHash: VAULT_DEPLOY_TX, index: 0, depType: "code" },
          { txHash: CKB_AUTH_DEPLOY_TX, index: 0, depType: "code" },
        ],
      },
    });
  } catch (error) {
    send(res, 500, { error: `vault provisioning failed: ${(error as Error).message}` });
  }
}

// ---------------------------------------------------------------------------
// Instant top-up (testnet dev convenience) - transfers CKB to an address so
// the wallet's owner can fund itself without waiting on the public faucet.
// Testnet only; guardrailed by amount cap + per-IP cooldown. The real,
// documented funding path is the external faucet.
// ---------------------------------------------------------------------------

async function topup(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!FAUCET_KEY) {
    send(res, 503, { error: "faucet not configured (FAUCET_KEY_FILE unset)" });
    return;
  }
  const ip = req.socket.remoteAddress ?? "unknown";
  if (Date.now() - (lastTopupByIp.get(ip) ?? 0) < FAUCET_COOLDOWN_MS) {
    send(res, 429, { error: "one top-up per minute per IP - try again shortly" });
    return;
  }

  let body: { address?: string; amountCkb?: number };
  try {
    body = JSON.parse(await readBody(req)) as typeof body;
  } catch {
    send(res, 400, { error: "invalid JSON" });
    return;
  }
  if (typeof body.address !== "string" || !body.address.startsWith("ckt")) {
    send(res, 400, { error: "address must be a testnet (ckt...) address" });
    return;
  }
  let amount = body.amountCkb ? BigInt(Math.round(body.amountCkb)) : TOPUP_DEFAULT_CKB;
  if (amount <= 0n) amount = TOPUP_DEFAULT_CKB;
  if (amount > TOPUP_MAX_CKB) amount = TOPUP_MAX_CKB;

  try {
    const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
    const signer = new ccc.SignerCkbPrivateKey(client, FAUCET_KEY);
    const to = await ccc.Address.fromString(body.address, client);
    const tx = ccc.Transaction.from({
      outputs: [{ lock: to.script, capacity: ccc.fixedPointFrom(amount.toString(), 8) }],
    });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);
    const txHash = await signer.sendTransaction(tx);
    lastTopupByIp.set(ip, Date.now());
    await client.waitTransaction(txHash);
    send(res, 200, { txHash, amountCkb: amount.toString() });
  } catch (error) {
    send(res, 500, { error: `top-up failed: ${(error as Error).message}` });
  }
}

// ---------------------------------------------------------------------------
// Receiver identity - the channel counterparty's pubkey is deployment
// state (it changes whenever the receiver node gets a fresh key), so the
// clients discover it from /api/health instead of hardcoding it.
// ---------------------------------------------------------------------------

let receiverPubkey: string | undefined;

async function getReceiverPubkey(): Promise<string | undefined> {
  if (receiverPubkey) return receiverPubkey;
  try {
    const response = await fetch(FIBER_RECEIVER_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }),
    });
    const json = (await response.json()) as { result?: { pubkey?: string } };
    if (typeof json.result?.pubkey === "string") receiverPubkey = json.result.pubkey;
  } catch {
    // receiver unreachable - leave undefined and retry on the next call
  }
  return receiverPubkey;
}

// ---------------------------------------------------------------------------
// Static app hosting (production)
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

function serveStatic(res: ServerResponse, urlPath: string): void {
  // The keychain build lives under /wallet on this same origin (its vite
  // base is /wallet/), separate from the game's dist.
  let dist = APP_DIST;
  if (WALLET_DIST && (urlPath === "/wallet" || urlPath.startsWith("/wallet/"))) {
    dist = WALLET_DIST;
    urlPath = urlPath.slice("/wallet".length) || "/";
  }
  if (!dist) {
    send(res, 404, { error: "not found" });
    return;
  }
  const safePath = normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(dist, safePath === "/" ? "index.html" : safePath);
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(dist, "index.html"); // SPA fallback
  }
  try {
    const content = readFileSync(filePath);
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
      "access-control-allow-origin": "*",
    });
    res.end(content);
  } catch {
    send(res, 404, { error: "not found" });
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = createServer((req, res) => {
  const url = req.url ?? "/";

  if (req.method === "OPTIONS") {
    send(res, 204, "");
    return;
  }

  if (req.method === "POST") {
    if (url === "/rpc") return void proxyRpc(req, res, FIBER_NODE_URL, NODE_METHODS);
    if (url === "/rpc-receiver") return void proxyRpc(req, res, FIBER_RECEIVER_URL, RECEIVER_METHODS);
    if (url === "/ckb-rpc") return void proxyRpc(req, res, CKB_RPC_URL, CKB_METHODS);
    if (url === "/api/provision-vault") return void provisionVault(req, res);
    if (url === "/api/topup") return void topup(req, res);
    send(res, 404, { error: "not found" });
    return;
  }

  if (req.method === "GET") {
    if (url === "/api/health") {
      void getReceiverPubkey().then((pubkey) => {
        send(res, 200, {
          ok: true,
          faucet: Boolean(FAUCET_KEY),
          vaultCodeHash: VAULT_CODE_HASH,
          receiverPubkey: pubkey ?? null,
        });
      });
      return;
    }
    serveStatic(res, url);
    return;
  }

  send(res, 405, { error: "method not allowed" });
});

server.listen(PORT, HOST, () => {
  console.log(`fikey relay listening on ${HOST ?? ""}:${PORT}`);
  console.log(`  /rpc          -> ${FIBER_NODE_URL} (${NODE_METHODS.size} methods)`);
  console.log(`  /rpc-receiver -> ${FIBER_RECEIVER_URL} (${RECEIVER_METHODS.size} methods)`);
  console.log(`  /ckb-rpc      -> ${CKB_RPC_URL} (${CKB_METHODS.size} methods)`);
  console.log(`  /api/provision-vault (faucet ${FAUCET_KEY ? "ENABLED" : "disabled - set FAUCET_KEY_FILE"})`);
  console.log(`  static app: ${APP_DIST ?? "(disabled - set APP_DIST)"}`);
  console.log(`  static /wallet: ${WALLET_DIST ?? "(disabled - set WALLET_DIST)"}`);
});
