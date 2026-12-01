/**
 * Speed Duel - a demo CKB game that accepts Fikey session payments. It shows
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
import { createArena, pickPassage, type LiveRun } from "./game.js";
import { openDuel, type DuelHandle } from "./duel.js";
import { createInvoice } from "./backend.js";

// --- Config ---------------------------------------------------------------
// The game's own receiver node (it collects the payments) and the hosted
// Fikey wallet origin. In production these are real URLs; in dev the wallet
// is a separate Vite app on :5175 (a distinct origin, so it isolates keys).
const WALLET_URL = import.meta.env.DEV ? "http://localhost:5175" : "/wallet";
const ROUND_COST = 5_000_000n; // 0.05 CKB per round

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

// --- Wallet availability ----------------------------------------------------
// @fikey/connect's requests wait forever on the wallet iframe's "ready"
// handshake, so a keychain that isn't running (dev: wallet app not started on
// :5175) makes connect() hang with no feedback. Guard every entry point with
// a reachability preflight + a handshake probe so the player gets an
// actionable error instead of a dead button.

const WALLET_HINT = import.meta.env.DEV
  ? `Fikey wallet is not running at ${WALLET_URL} — start it with: pnpm --filter wallet dev`
  : "The Fikey wallet is unreachable right now. Please try again in a moment.";

/** True if the wallet origin answers at all (opaque no-cors response is fine). */
async function walletReachable(): Promise<boolean> {
  try {
    await fetch(WALLET_URL, { mode: "no-cors", signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

function createFikey() {
  const f = createFikeyConnect({ walletUrl: WALLET_URL, appName: "Speed Duel" });
  f.on("session", (data) => {
    session = data as FikeySession;
    budgetRefresh?.();
  });
  return f;
}

let fikey = createFikey();

/**
 * Ensure the wallet iframe is loaded and answering before a UI call. If the
 * wallet came up AFTER this page loaded, the original iframe is a dead
 * document - rebuild the connect instance so the player doesn't need a
 * manual page reload.
 */
async function ensureWallet(): Promise<void> {
  if (!(await walletReachable())) throw new Error(WALLET_HINT);
  try {
    await withTimeout(fikey.getSession(), 3000, "handshake timeout");
  } catch {
    fikey.destroy();
    fikey = createFikey();
    await withTimeout(
      fikey.getSession(),
      8000,
      "The Fikey wallet is up but not responding — reload the page and try again.",
    );
  }
}

// --- Shell ------------------------------------------------------------------

const root = document.getElementById("app")!;
const heroTitle = document.createElement("h1");
heroTitle.className = "fk-h1";
heroTitle.innerHTML = 'Speed Duel.<br /><span class="fk-accent-text">Pay per round. No popups.</span>';
const heroSub = document.createElement("p");
heroSub.className = "fk-sub";
heroSub.textContent = "A typing race against a ghost — every round is a real on-network micro-payment, approved once, enforced on-chain.";
const panel = createPanel({ name: "Speed Duel", logo: "S" });
const foot = document.createElement("p");
foot.className = "sd-foot";
foot.textContent = "Runs on CKB testnet over Fiber. Your wallet and keys live in the Fikey keychain, not this game.";
root.append(heroTitle, heroSub, panel.element, foot);

const ADDRESS_STORE = "fikey.speedduel.address";

let rounds = 0;
let bestWpm: number | undefined;
let session: FikeySession | null = null;
let budgetRefresh: (() => void) | undefined;

// --- Screen: Connect --------------------------------------------------------

function showConnect(): void {
  panel.show(
    createHeading("Race instantly", "Connect the Fikey wallet once, then every duel pays itself in real time. Non-custodial — you can always reclaim your funds."),
    createButton({
      label: "Connect wallet",
      variant: "primary",
      large: true,
      onClick: async () => {
        try {
          await ensureWallet();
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
    createHeading("Ready when you are", "Start a play session — you'll approve a spending limit once in your wallet, then race with zero prompts."),
    createButton({
      label: "Start a session",
      variant: "primary",
      large: true,
      onClick: async () => {
        try {
          await ensureWallet();
          session = await fikey.startSession({ capCkb: 300, hours: 2, receiverPubkey: await getReceiverPubkey() });
          toast("Session ready", { kind: "success" });
          rounds = 0; bestWpm = undefined;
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
  const tile = createTile({ eyebrow: "Speed Duel", badge: "LIVE", badgeLive: true, amountLabel: "Cost per round" });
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
      { label: "Best WPM", value: bestWpm === undefined ? "—" : String(bestWpm) },
      { label: "Spent", value: `${formatCkb(BigInt(session.spent))} CKB` },
    ]);
    status.set("live", "Session active", shortAddress(address));
  };
  budgetRefresh();

  let busy = false;
  const setBusy = (value: boolean) => {
    busy = value;
    ghostBtn.disabled = value;
    duelBtn.disabled = value;
  };

  /** Pay one 0.05 CKB entry through the session (shared by both modes). */
  const payEntry = async (description: string): Promise<void> => {
    const invoice = await createInvoice(ROUND_COST, description);
    const result = await fikey.pay({ invoice, amountCkb: 0.05 });
    if (!result.ok) throw new Error(result.error ?? "payment failed");
    toast(`Paid in ${result.ms} ms`, { kind: "success", amount: `−${formatCkb(ROUND_COST)} CKB` });
    rounds += 1;
    budgetRefresh?.();
  };

  // --- Solo: race the ghost ---------------------------------------------
  const playRound = async () => {
    if (busy) return;
    setBusy(true);
    try {
      arena.setIdle("Paying 0.05 CKB...");
      await ensureWallet();
      await payEntry(`speed-duel round ${rounds + 1}`);
      const outcome = await arena.play(pickPassage());
      if (outcome.kind === "win" && (bestWpm === undefined || outcome.wpm > bestWpm)) bestWpm = outcome.wpm;
      budgetRefresh?.();
    } catch (error) {
      toast((error as Error).message, { kind: "error", durationMs: 5000 });
      arena.setIdle("Pay 0.05 CKB to start a duel");
    } finally {
      setBusy(false);
    }
  };

  // --- Multiplayer: race a live opponent ---------------------------------
  const playDuel = async () => {
    if (busy) return;
    setBusy(true);
    let duel: DuelHandle | undefined;
    let live: LiveRun | undefined;
    try {
      await ensureWallet();

      // Wire the server's events into awaitable checkpoints.
      const matched = deferred<{ passage: string; seat: number }>();
      const myTurnToPay = deferred<void>();
      const raceStart = deferred<number>();
      const finalResult = deferred<
        { winnerSeat: number; ms: number; wpm: number } | { forfeit: true }
      >();
      let passageLen = 1;
      let racing = false;
      const fail = (message: string) => {
        const err = new Error(message);
        matched.reject(err);
        myTurnToPay.reject(err);
        raceStart.reject(err);
        finalResult.reject(err);
      };

      arena.setStatus("Finding an opponent...", "Open this game in another tab or browser to race yourself.");
      duel = openDuel({
        queued: () => arena.setStatus("Waiting for an opponent...", "Open this game in another tab or browser to race yourself."),
        matched: (passage, seat) => {
          passageLen = passage.length;
          matched.resolve({ passage, seat });
        },
        pay: () => myTurnToPay.resolve(),
        opponentPaying: () => arena.setStatus("Opponent found", "They're paying their entry..."),
        start: (inMs) => raceStart.resolve(inMs),
        opponentProgress: (chars) => arena.setOpponentProgress(chars / passageLen),
        result: (winnerSeat, ms, wpm) => finalResult.resolve({ winnerSeat, ms, wpm }),
        opponentLeft: () => {
          if (racing) finalResult.resolve({ forfeit: true });
          else fail("Your opponent left before the race started.");
        },
        cancelled: (reason) => fail(reason),
        error: (message) => fail(message),
      });

      const { passage, seat } = await matched.promise;
      await myTurnToPay.promise;
      arena.setStatus("Opponent found — paying 0.05 CKB entry...", "Both racers pay the entry; winner takes the glory.");
      await payEntry(`speed-duel 1v1 entry (seat ${seat})`);
      duel.paid();
      arena.setStatus("Entry paid", "Waiting for your opponent's entry...");

      const inMs = await raceStart.promise;
      racing = true;
      await arena.countdown(Math.max(1, Math.round(inMs / 1000)), passage);
      live = arena.playLive(passage, (chars) => duel!.progress(chars));
      live.done.then(({ ms }) => duel!.finish(ms)).catch(() => {});

      const result = await finalResult.promise;
      live.stop();
      if ("forfeit" in result) {
        arena.showOutcome(true, "Opponent left", "You win by forfeit.");
      } else {
        const win = result.winnerSeat === seat;
        if (win && (bestWpm === undefined || result.wpm > bestWpm)) bestWpm = result.wpm;
        arena.showOutcome(
          win,
          `${result.wpm} WPM`,
          win ? "You finished first. Rematch?" : "They finished first — round still counted.",
        );
      }
      budgetRefresh?.();
    } catch (error) {
      live?.stop();
      toast((error as Error).message, { kind: "error", durationMs: 5000 });
      arena.setIdle("Pay 0.05 CKB to start a duel");
    } finally {
      duel?.close();
      setBusy(false);
    }
  };

  const ghostBtn = createButton({ label: "Race the ghost", variant: "default", large: true, onClick: playRound });
  const duelBtn = createButton({ label: "Race a player", variant: "primary", large: true, onClick: playDuel });
  const cashOutBtn = createButton({ label: "Cash out", variant: "ghost", onClick: () => cashOut(address) });
  const actions = document.createElement("div");
  actions.className = "fk-modal-actions";
  actions.append(ghostBtn, duelBtn);
  const actions2 = document.createElement("div");
  actions2.className = "fk-modal-actions";
  actions2.append(cashOutBtn);

  panel.show(tile.element, arena.element, stats.element, budget.element, actions, actions2, status.element);
}

/** A promise plus its out-of-band resolve/reject (for event-driven flows). */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// --- Cash out ---------------------------------------------------------------

async function cashOut(address: string): Promise<void> {
  try {
    await ensureWallet();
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
  const bestLine = bestWpm === undefined ? "" : ` Best speed: ${bestWpm} WPM.`;
  const children: HTMLElement[] = [
    createHeading("You're settled", `Raced ${rounds} round${rounds === 1 ? "" : "s"}.${bestLine} Your balance is back under your keys alone.`),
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
      // Don't let a dead wallet iframe hang the boot forever - fall through
      // to the connect screen, whose click handler explains what's wrong.
      const s = await withTimeout(fikey.getSession(), 5000, WALLET_HINT);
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
