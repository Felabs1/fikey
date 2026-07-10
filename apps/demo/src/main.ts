import { createSession, pay, closeSession, getStatus } from "@fikey/sdk";
import { createWallet } from "./wallet.js";
import { createInvoice } from "./invoice.js";

// Routed through the Vite dev proxy (see vite.config.ts) to avoid CORS
// when calling the Fiber node's RPC directly from the browser. Only works
// under `pnpm --filter demo dev` - not a production URL.
const NODE_URL = "/rpc"; // node1 (payer) via the Vite dev proxy

// Real, live demo config (Phase 4 item 3): points at the deployed vault
// script and the funded test vault cell used throughout Phase 4
// verification (see docs/EXECUTION_PLAN.md Phase 4). The keys below are
// throwaway TEST keys (0x11... owner / 0x22... session), also used by the
// vault-script Rust tests - fine to commit for a hackathon demo, never do
// this with real key material.
const CKB_RPC_URL = "/ckb-rpc"; // CKB testnet gateway via the Vite dev proxy
const PEER_PUBKEY = "021ebbaf3ebe084ebfb0e8d4e2d2c578cb06ff68f86d4d2d4a2bbcf4d043a51b84"; // node2 (receiver)
const SESSION_PRIVATE_KEY = "0x2222222222222222222222222222222222222222222222222222222222222222";
const VAULT = {
  // Current deployed vault-script (docs/EXECUTION_PLAN.md Phase 3 item 2,
  // "CURRENT deployment")
  codeHash: "0x55b94fe60af6576e0ccf168dfe3721436eb384aefe18a9c23708f00d8148c32c",
  hashType: "data2" as const,
  // 78-byte VaultArgs: version 0, owner/session auth (blake160 of the test
  // keys above), cap = 300 CKB, expiry far-future. Matches the live funded
  // vault cell on testnet.
  args: "0x0000f949a9cc83edefcd580eb3f0f3bae187c4d008db00a1d89d8870b116ec25fb33a8c1f762ae6dcc523800ac23fc060000000000000000000000ff9f724e180900000000000000000000000000",
  cellDeps: [
    // vault-script's own deployed cell
    { txHash: "0x3ada53ced9686aa4a297dc55b1750b685d312c5c6de455e1ecd6bfa002b57b27", index: 0, depType: "code" as const },
    // ckb-auth (the vault spawns into it - see docs/RESEARCH.md)
    { txHash: "0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7", index: 0, depType: "code" as const },
  ],
};
// 250 CKB. Two Fiber minimums stack here (both confirmed live): the raw
// funding amount must be >= 120 CKB, AND the acceptor evaluates the
// EFFECTIVE amount (funding minus that 120 CKB floor) against its
// auto-accept minimum - node2's is 100 CKB, so anything under 220 CKB total
// sits "pending manual acceptance" until the open times out. 250 CKB gives
// an effective 130 CKB channel and stays under the vault's 300 CKB session
// cap. The vault holds two cells (~300 + ~400 CKB); the funding builder
// collects as many as it needs and returns change to the vault lock.
const FUNDING_AMOUNT = 25_000_000_000n;

const createWalletBtn = document.getElementById(
  "create-wallet",
) as HTMLButtonElement;
const approveSessionBtn = document.getElementById(
  "approve-session",
) as HTMLButtonElement;
const playBtn = document.getElementById("play") as HTMLButtonElement;
const cashOutBtn = document.getElementById("cash-out") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLDivElement;
const logEl = document.getElementById("log") as HTMLDivElement;

let wallet: ReturnType<typeof createWallet> | undefined;
let sessionId: string | undefined;

function log(message: string): void {
  logEl.textContent = `${logEl.textContent ?? ""}${message}\n`;
}

function renderStatus(): void {
  if (!sessionId) {
    statusEl.textContent = wallet
      ? `Wallet: ${wallet.address}\nNo session yet.`
      : "No wallet yet.";
    return;
  }
  const status = getStatus(sessionId);
  statusEl.textContent = [
    `Wallet: ${wallet?.address}`,
    `Session: ${sessionId}`,
    `Remaining budget: ${status.remainingBudget} shannons`,
    `Expires at: ${new Date(status.expiresAt).toLocaleTimeString()}`,
    `Channel state: ${status.channelState}`,
  ].join("\n");
}

createWalletBtn.addEventListener("click", () => {
  wallet = createWallet();
  log(`Created wallet ${wallet.address} (stub keypair).`);
  approveSessionBtn.disabled = false;
  renderStatus();
});

approveSessionBtn.addEventListener("click", async () => {
  log("Opening vault-funded channel (takes ~1-2 min on testnet)...");
  const session = await createSession({
    nodeUrl: NODE_URL,
    ckbRpcUrl: CKB_RPC_URL,
    peerPubkey: PEER_PUBKEY,
    sessionPrivateKey: SESSION_PRIVATE_KEY,
    vault: VAULT,
    fundingAmount: FUNDING_AMOUNT,
    onProgress: (message) => log(`  ${message}`),
  });
  sessionId = session.id;
  log(`Approved session ${session.id} (cap=${session.cap}, channel status: ${session.status}).`);
  playBtn.disabled = false;
  cashOutBtn.disabled = false;
  renderStatus();
});

playBtn.addEventListener("click", async () => {
  if (!sessionId) return;

  const PAYMENT_AMOUNT = 10_000_000n; // 0.1 CKB in shannons — safely under channel liquidity

  for (let i = 0; i < 3; i++) {
    try {
      // Create a FRESH invoice on the receiving node for THIS payment.
      // Single-use: a new one is required every time.
      const invoice = await createInvoice({
        amount: PAYMENT_AMOUNT,
        description: `demo payment ${i + 1}`,
      });

      const result = await pay(sessionId, invoice);
      log(`Payment ${i + 1}: ${result.status}`);
    } catch (err) {
      log(`Payment ${i + 1} failed: ${(err as Error).message}`);
    }
    renderStatus();
  }
});

cashOutBtn.addEventListener("click", async () => {
  if (!sessionId) return;
  log("Cashing out (cooperative close, takes ~1-3 min)...");
  await closeSession(sessionId, (message) => log(`  ${message}`));
  log(
    `Closed session ${sessionId}. Channel balance settled on-chain to the owner's address.`,
  );
  playBtn.disabled = true;
  cashOutBtn.disabled = true;
  renderStatus();
});

renderStatus();
