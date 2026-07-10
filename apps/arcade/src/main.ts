/**
 * Quick Draw - a consumer-facing arcade demo built on the Fikey session
 * wallet. The full player journey: Connect (real in-browser wallet) →
 * Approve (one popup, real on-chain vault) → Play (every round is a real
 * 0.1 CKB Fiber payment) → Cash out (real on-chain settlement to the
 * player's own address).
 */
import "@fikey/kit/styles.css";
import "./style.css";
import {
  createPanel, createHeading, createStepper, createTile, createStatTiles,
  createRowList, createButton, createStatusPill, createBudgetBar,
  createStatusFeed, requestApproval, toast, formatCkb, shortAddress,
} from "@fikey/kit";
import { createSession, pay, closeSession, getStatus } from "@fikey/sdk";
import { ensureWallet, type Wallet } from "./wallet.js";
import { provisionVault, createInvoice, findSettlementTx } from "./backend.js";
import { createArena } from "./game.js";

// --- Game/operator config -------------------------------------------------
// The game's own receiver node (it takes the payments). Players never see
// or configure any of this.
const RECEIVER_PUBKEY = "021ebbaf3ebe084ebfb0e8d4e2d2c578cb06ff68f86d4d2d4a2bbcf4d043a51b84";
const SESSION_CAP = 30_000_000_000n; // 300 CKB - shown in the approval popup
const SESSION_HOURS = 2;
const FUNDING_AMOUNT = 25_000_000_000n; // 250 CKB (>= Fiber's stacked minimums, under cap)
const ROUND_COST = 10_000_000n; // 0.1 CKB per round
const EXPLORER = "https://pudge.explorer.nervos.org/transaction/";

// --- App state --------------------------------------------------------------

let wallet: Wallet;
let sessionId: string | undefined;
let spentInSession = 0n;
let rounds = 0;
let bestMs: number | undefined;

// --- Shell ------------------------------------------------------------------

const root = document.getElementById("app")!;
const heroTitle = document.createElement("h1");
heroTitle.className = "fk-h1";
heroTitle.innerHTML = 'Quick Draw.<br /><span class="fk-accent-text">Pay per round. No popups.</span>';
const heroSub = document.createElement("p");
heroSub.className = "fk-sub";
heroSub.textContent = "A reaction game where every round is a real on-network micro-payment - approved once, enforced on-chain.";
const panel = createPanel({});
const steps = createStepper([
  { label: "Connect" },
  { label: "Approve" },
  { label: "Play", icon: "🎮" },
  { label: "Cash out", icon: "↗" },
]);
const foot = document.createElement("p");
foot.className = "qd-foot";
foot.textContent = "Runs on CKB testnet over Fiber Network. Your keys never leave this browser.";
root.append(heroTitle, heroSub, panel.element, foot);

// --- Screen: Connect --------------------------------------------------------

async function showConnect(): Promise<void> {
  steps.set(0);
  const cta = createButton({
    label: "Create my wallet",
    variant: "gradient",
    large: true,
    onClick: async () => {
      cta.disabled = true;
      const { wallet: w, created } = await ensureWallet();
      wallet = w;
      toast(created ? "Wallet created - keys stay in this browser" : "Welcome back", { kind: "success" });
      showApprove();
    },
  });

  const existing = localStorage.getItem("fikey.wallet.v1");
  if (existing) cta.textContent = "Continue";

  panel.show(
    steps.element,
    createHeading("Your instant game wallet", "One approval, then every round pays itself in real time. Non-custodial - you can always reclaim your funds."),
    cta,
  );
}

// --- Screen: Approve --------------------------------------------------------

function showApprove(): void {
  steps.set(1);
  const status = createStatusPill();
  status.set("none", "No session", shortAddress(wallet.ownerAddress));

  const cta = createButton({
    label: "Start a session",
    variant: "gradient",
    large: true,
    onClick: async () => {
      const approved = await requestApproval({
        appName: "Quick Draw",
        cap: SESSION_CAP,
        expiresAt: Date.now() + SESSION_HOURS * 3_600_000,
        details: { Network: "CKB testnet", "Per-round cost": `${formatCkb(ROUND_COST)} CKB` },
      });
      if (!approved) {
        toast("Session denied", { kind: "error" });
        return;
      }
      cta.disabled = true;

      const feed = createStatusFeed();
      panel.show(
        steps.element,
        createHeading("Opening your session", "This takes a minute or two on testnet - your vault and payment channel are being created for real."),
        feed.element,
        status.element,
      );
      status.set("pending", "Opening", shortAddress(wallet.ownerAddress));

      try {
        feed.push("Creating your on-chain vault...");
        const provisioned = await provisionVault({
          ownerPubkeyHash: wallet.ownerPubkeyHash,
          sessionPubkeyHash: wallet.sessionPubkeyHash,
          capShannons: SESSION_CAP,
          expiryMs: Date.now() + SESSION_HOURS * 3_600_000,
        });

        const session = await createSession({
          nodeUrl: "/rpc",
          ckbRpcUrl: "/ckb-rpc",
          peerPubkey: RECEIVER_PUBKEY,
          sessionPrivateKey: wallet.sessionPrivateKey,
          vault: provisioned.vault,
          fundingAmount: FUNDING_AMOUNT,
          onProgress: (message) => feed.push(message),
        });
        if (session.status !== "open") throw new Error("The network is slow right now - session did not open in time");

        sessionId = session.id;
        spentInSession = 0n;
        rounds = 0;
        bestMs = undefined;
        feed.done("Session ready - go play!");
        toast("Session approved", { kind: "success" });
        setTimeout(showPlay, 900);
      } catch (error) {
        toast((error as Error).message, { kind: "error", durationMs: 6000 });
        showApprove();
      }
    },
  });

  panel.show(
    steps.element,
    createHeading("Approve a play session", "Quick Draw will ask for a spending limit. You approve once - the limit is enforced by the chain itself, not by trust."),
    cta,
    status.element,
  );
}

// --- Screen: Play -------------------------------------------------------------

function showPlay(): void {
  steps.set(2);

  const tile = createTile({ eyebrow: "Quick Draw", badge: "LIVE", badgeLive: true, amountLabel: "Cost per round" });
  tile.amount.set(formatCkb(ROUND_COST), "CKB");

  const stats = createStatTiles();
  const budget = createBudgetBar();
  const status = createStatusPill();
  const arena = createArena();

  const refresh = () => {
    const s = getStatus(sessionId!);
    budget.set(s.remainingBudget, SESSION_CAP);
    stats.set([
      { label: "Rounds", value: String(rounds) },
      { label: "Best time", value: bestMs === undefined ? "—" : `${bestMs} ms` },
      { label: "Spent", value: `${formatCkb(spentInSession)} CKB` },
    ]);
    status.set(s.channelState === "open" ? "live" : "pending", "Session active", shortAddress(wallet.ownerAddress));
  };

  let playing = false;
  const playRound = async () => {
    if (playing || !sessionId) return;
    playing = true;
    playBtn.disabled = true;
    try {
      arena.setIdle("Paying 0.1 CKB...");
      const invoice = await createInvoice(ROUND_COST, `quick-draw round ${rounds + 1}`);
      const started = performance.now();
      const result = await pay(sessionId, invoice);
      if (result.status !== "Success") throw new Error(result.error ?? "payment failed");
      const payMs = Math.round(performance.now() - started);
      toast(`Paid in ${payMs} ms`, { kind: "success", amount: `−${formatCkb(ROUND_COST)} CKB` });
      spentInSession += ROUND_COST;
      rounds += 1;
      refresh();

      const outcome = await arena.play();
      if (outcome.kind === "scored" && (bestMs === undefined || outcome.ms < bestMs)) bestMs = outcome.ms;
      refresh();
    } catch (error) {
      toast((error as Error).message, { kind: "error", durationMs: 5000 });
      arena.setIdle("Pay 0.1 CKB to arm a round");
    } finally {
      playing = false;
      playBtn.disabled = false;
    }
  };

  const playBtn = createButton({ label: "Play a round", variant: "gradient", large: true, onClick: playRound });
  const cashOutBtn = createButton({ label: "Cash out", variant: "ghost", onClick: showCashOut });

  const actions = document.createElement("div");
  actions.className = "fk-modal-actions";
  actions.append(cashOutBtn, playBtn);

  refresh();
  panel.show(steps.element, tile.element, arena.element, stats.element, budget.element, actions, status.element);
}

// --- Screen: Cash out --------------------------------------------------------

function showCashOut(): void {
  steps.set(3);

  const available = FUNDING_AMOUNT - spentInSession;
  const tile = createTile({ eyebrow: "Available", amountLabel: "" });
  tile.amount.set(formatCkb(available), "CKB", "settles to your own address");

  const rows = createRowList();
  rows.set([
    { label: "To", value: shortAddress(wallet.ownerAddress), mono: true },
    { label: "Network fee", value: "< 0.0001 CKB" },
    { label: "Arrives in", value: "~1-3 minutes" },
  ]);

  const status = createStatusPill();
  status.set("live", "Session active", shortAddress(wallet.ownerAddress));

  const back = createButton({ label: "Keep playing", variant: "ghost", onClick: showPlay });
  const confirm = createButton({
    label: "Confirm cash out",
    variant: "gradient",
    onClick: async () => {
      confirm.disabled = true;
      back.disabled = true;
      const feed = createStatusFeed();
      panel.show(
        steps.element,
        createHeading("Settling on-chain", "Cooperatively closing your payment channel and returning the balance to your address."),
        feed.element,
        status.element,
      );
      status.set("pending", "Settling", shortAddress(wallet.ownerAddress));
      try {
        await closeSession(sessionId!, (message) => feed.push(message));
        feed.done("Settled.");
        const txHash = await findSettlementTx(wallet.ownerPubkeyHash);
        showDone(txHash);
      } catch (error) {
        toast((error as Error).message, { kind: "error", durationMs: 6000 });
        showCashOut();
      }
    },
  });

  const actions = document.createElement("div");
  actions.className = "fk-modal-actions";
  actions.append(back, confirm);

  panel.show(
    steps.element,
    createHeading("Cash out", "Withdraw your session balance back to your wallet."),
    tile.element,
    rows.element,
    actions,
    status.element,
  );
}

// --- Screen: Done --------------------------------------------------------------

function showDone(settlementTxHash?: string): void {
  steps.set(4); // everything done

  const tile = createTile({ eyebrow: "Settled on-chain", amountLabel: "" });
  tile.amount.set(formatCkb(FUNDING_AMOUNT - spentInSession), "CKB", "back at your own address");

  const status = createStatusPill();
  status.set("closed", "Session closed", shortAddress(wallet.ownerAddress));

  const again = createButton({ label: "Play again", variant: "gradient", large: true, onClick: showApprove });

  const children: HTMLElement[] = [
    steps.element,
    createHeading("You're settled", `Played ${rounds} round${rounds === 1 ? "" : "s"}, spent ${formatCkb(spentInSession)} CKB. The rest is back under your keys alone.`),
    tile.element,
  ];
  if (settlementTxHash) {
    const link = createButton({
      label: "View settlement on explorer",
      variant: "ghost",
      onClick: () => window.open(`${EXPLORER}${settlementTxHash}`, "_blank"),
    });
    children.push(link);
  }
  children.push(again, status.element);
  sessionId = undefined;
  panel.show(...children);
}

// --- Boot -----------------------------------------------------------------------

void showConnect();
