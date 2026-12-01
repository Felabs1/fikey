/**
 * Quick Draw - a demo CKB game that accepts Fikey session payments. It shows
 * the third-party integration exactly as a real game would write it: install
 * @fikey/connect, render a Connect button, request a session, and pay
 * invoices. The game never touches keys, vaults, or channels - the embedded
 * Fikey keychain (a separate origin) does all of that.
 */
import "@fikey/kit/styles.css";
import "./style.css";
import {
  createPanel, createHeading, createTile, createStatTiles, createButton,
  createStatusPill, createBudgetBar, toast, formatCkb, shortAddress,
} from "@fikey/kit";
import { createFikeyConnect, type FikeySession } from "@fikey/connect";
import { createArena } from "./game.js";
import { createInvoice } from "./backend.js";

// --- Config ---------------------------------------------------------------
// The game's own receiver node (it collects the payments) and the hosted
// Fikey wallet origin. In production these are real URLs; in dev the wallet
// is a separate Vite app on :5175 (a distinct origin, so it isolates keys).
const WALLET_URL = import.meta.env.DEV ? "http://localhost:5175" : "/wallet";
const ROUND_COST = 10_000_000n; // 0.1 CKB per round

// The channel counterparty is deployment state (the operator's receiver node
// identity changes whenever that node gets a fresh key), so discover it from
// the relay at session time; the constant is a dev-only fallback for when no
// relay is reachable.
const FALLBACK_RECEIVER_PUBKEY = "021ebbaf3ebe084ebfb0e8d4e2d2c578cb06ff68f86d4d2d4a2bbcf4d043a51b84";
let receiverPubkeyCache: string | undefined;
async function getReceiverPubkey(): Promise<string> {
  if (receiverPubkeyCache) return receiverPubkeyCache;
  try {
    const health = (await (await fetch("/api/health")).json()) as { receiverPubkey?: string | null };
    if (typeof health.receiverPubkey === "string" && health.receiverPubkey) {
      receiverPubkeyCache = health.receiverPubkey;
      return receiverPubkeyCache;
    }
  } catch {
    // relay unreachable - fall through to the dev fallback
  }
  return FALLBACK_RECEIVER_PUBKEY;
}

const fikey = createFikeyConnect({ walletUrl: WALLET_URL, appName: "Quick Draw" });

// --- Shell ------------------------------------------------------------------

const root = document.getElementById("app")!;
const heroTitle = document.createElement("h1");
heroTitle.className = "fk-h1";
heroTitle.innerHTML = 'Quick Draw.<br /><span class="fk-accent-text">Pay per round. No popups.</span>';
const heroSub = document.createElement("p");
heroSub.className = "fk-sub";
heroSub.textContent = "A reaction game where every round is a real on-network micro-payment — approved once, enforced on-chain.";
const panel = createPanel({ name: "Quick Draw", logo: "Q" });
const foot = document.createElement("p");
foot.className = "qd-foot";
foot.textContent = "Runs on CKB testnet over Fiber. Your wallet and keys live in the Fikey keychain, not this game.";
root.append(heroTitle, heroSub, panel.element, foot);

const ADDRESS_STORE = "fikey.arcade.address";

let rounds = 0;
let bestMs: number | undefined;
let session: FikeySession | null = null;

fikey.on("session", (data) => {
  session = data as FikeySession;
  budgetRefresh?.();
});
let budgetRefresh: (() => void) | undefined;

// --- Screen: Connect --------------------------------------------------------

function showConnect(): void {
  panel.show(
    createHeading("Play instantly", "Connect the Fikey wallet once, then every round pays itself in real time. Non-custodial — you can always reclaim your funds."),
    createButton({
      label: "Connect wallet",
      variant: "primary",
      large: true,
      onClick: async () => {
        try {
          const account = await fikey.connect();
          localStorage.setItem(ADDRESS_STORE, account.address);
          toast("Wallet connected", { kind: "success" });
          showLobby(account.address);
        } catch (error) {
          toast((error as Error).message, { kind: "error" });
        }
      },
    }),
  );
}

// --- Screen: Lobby (connected, no session yet) ------------------------------

function showLobby(address: string): void {
  const status = createStatusPill();
  status.set("closed", "Connected", shortAddress(address));
  panel.show(
    createHeading("Ready when you are", "Start a play session — you'll approve a spending limit once in your wallet, then play with zero prompts."),
    createButton({
      label: "Start a session",
      variant: "primary",
      large: true,
      onClick: async () => {
        try {
          session = await fikey.startSession({ capCkb: 300, hours: 2, receiverPubkey: await getReceiverPubkey() });
          toast("Session ready", { kind: "success" });
          rounds = 0; bestMs = undefined;
          showPlay(address);
        } catch (error) {
          toast((error as Error).message, { kind: "error", durationMs: 6000 });
        }
      },
    }),
    status.element,
  );
}

// --- Screen: Play -----------------------------------------------------------

function showPlay(address: string): void {
  const tile = createTile({ eyebrow: "Quick Draw", badge: "LIVE", badgeLive: true, amountLabel: "Cost per round" });
  tile.amount.set(formatCkb(ROUND_COST), "CKB");

  const stats = createStatTiles();
  const budget = createBudgetBar();
  const status = createStatusPill();
  const arena = createArena();

  budgetRefresh = () => {
    if (!session) return;
    budget.set(BigInt(session.remaining), BigInt(session.cap));
    stats.set([
      { label: "Rounds", value: String(rounds) },
      { label: "Best time", value: bestMs === undefined ? "—" : `${bestMs} ms` },
      { label: "Spent", value: `${formatCkb(BigInt(session.spent))} CKB` },
    ]);
    status.set("live", "Session active", shortAddress(address));
  };
  budgetRefresh();

  let busy = false;
  const playRound = async () => {
    if (busy) return;
    busy = true;
    playBtn.disabled = true;
    try {
      arena.setIdle("Paying 0.1 CKB...");
      const invoice = await createInvoice(ROUND_COST, `quick-draw round ${rounds + 1}`);
      const result = await fikey.pay({ invoice, amountCkb: 0.1 });
      if (!result.ok) throw new Error(result.error ?? "payment failed");
      toast(`Paid in ${result.ms} ms`, { kind: "success", amount: `−${formatCkb(ROUND_COST)} CKB` });
      rounds += 1;
      budgetRefresh?.();
      const outcome = await arena.play();
      if (outcome.kind === "scored" && (bestMs === undefined || outcome.ms < bestMs)) bestMs = outcome.ms;
      budgetRefresh?.();
    } catch (error) {
      toast((error as Error).message, { kind: "error", durationMs: 5000 });
      arena.setIdle("Pay 0.1 CKB to arm a round");
    } finally {
      busy = false;
      playBtn.disabled = false;
    }
  };

  const playBtn = createButton({ label: "Play a round", variant: "primary", large: true, onClick: playRound });
  const cashOutBtn = createButton({ label: "Cash out", variant: "ghost", onClick: () => cashOut(address) });
  const actions = document.createElement("div");
  actions.className = "fk-modal-actions";
  actions.append(cashOutBtn, playBtn);

  panel.show(tile.element, arena.element, stats.element, budget.element, actions, status.element);
}

// --- Cash out ---------------------------------------------------------------

async function cashOut(address: string): Promise<void> {
  try {
    const result = await fikey.cashOut();
    toast("Settled on-chain", { kind: "success" });
    showDone(address, result.settlementTx);
  } catch (error) {
    toast((error as Error).message, { kind: "error", durationMs: 6000 });
  }
}

function showDone(address: string, settlementTx?: string): void {
  const status = createStatusPill();
  status.set("closed", "Session closed", shortAddress(address));
  const children: HTMLElement[] = [
    createHeading("You're settled", `Played ${rounds} round${rounds === 1 ? "" : "s"}. Your balance is back under your keys alone.`),
  ];
  if (settlementTx) {
    children.push(createButton({
      label: "View settlement on explorer",
      variant: "ghost",
      onClick: () => window.open(`https://pudge.explorer.nervos.org/transaction/${settlementTx}`, "_blank"),
    }));
  }
  children.push(
    createButton({ label: "Play again", variant: "primary", large: true, onClick: () => showLobby(address) }),
    status.element,
  );
  panel.show(...children);
}

// On load, resume an active session if one survived a reload - no reconnect,
// no re-approval, no password (pay/cash-out are keyless). Otherwise, connect.
async function boot(): Promise<void> {
  const savedAddress = localStorage.getItem(ADDRESS_STORE);
  if (savedAddress) {
    try {
      const s = await fikey.getSession();
      if (s.active) {
        session = s;
        toast("Session resumed", { kind: "success" });
        showPlay(savedAddress);
        return;
      }
    } catch {
      // fall through to the connect screen
    }
  }
  showConnect();
}

void boot();
