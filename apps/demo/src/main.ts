import { createSession, pay, closeSession, getStatus } from "@fikey/sdk";
import { createWallet } from "./wallet.js";
import { createInvoice } from "./invoice.js";

// Routed through the Vite dev proxy (see vite.config.ts) to avoid CORS
// when calling the Fiber node's RPC directly from the browser. Only works
// under `pnpm --filter demo dev` - not a production URL.
const NODE_URL = "/rpc"; // TODO: confirm default fnn RPC port/URL, and a real (non-dev-proxy) transport for production
const SESSION_CAP = 100_000_000_000n; // 1,000 CKB in shannons, placeholder
const SESSION_DURATION_MS = 10 * 60 * 1000; // 10 minutes, placeholder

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
  const session = await createSession({
    cap: SESSION_CAP,
    expiresAt: Date.now() + SESSION_DURATION_MS,
    nodeUrl: NODE_URL,
  });
  sessionId = session.id;
  log(
    `Approved session ${session.id} (cap=${SESSION_CAP}, stub channel open).`,
  );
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
  await closeSession(sessionId);
  log(
    `Closed session ${sessionId}. Funds return to the owner key via the vault script.`,
  );
  playBtn.disabled = true;
  cashOutBtn.disabled = true;
  renderStatus();
});

renderStatus();
