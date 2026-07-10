/**
 * The Fikey keychain. Runs at its own origin, embedded cross-origin by games
 * via @fikey/connect. Holds the user's keys, funds/creates their vault from
 * their own balance, opens/closes the payment channel, and pays invoices -
 * all behind a small postMessage protocol. Keys never leave this frame.
 */
import "@fikey/kit/styles.css";
import {
  createPanel, createHeading, createButton, createStatusPill, createRowList,
  createStatusFeed, createTile, toast, formatCkb, shortAddress,
} from "@fikey/kit";
import {
  FIKEY_CHANNEL, isFikeyMessage,
  type FikeyMethod, type FikeyAccount, type FikeySession,
  type StartSessionParams, type PayParams, type PayResult, type CashOutResult,
} from "@fikey/connect/protocol";
import { createSession, pay as sdkPay, closeSession, getStatus } from "@fikey/sdk";
import { ensureKeys, type Keys } from "./keys.js";
import { ownerBalance, createVaultCell } from "./vault.js";
import {
  FIBER_NODE_URL, CKB_RPC_URL, DEFAULT_RECEIVER_PUBKEY, FUNDING_AMOUNT,
  MIN_OWNER_BALANCE, DEFAULT_CAP_SHANNONS, DEFAULT_SESSION_HOURS,
  EXTERNAL_FAUCET_URL, EXPLORER_TX_URL,
} from "./config.js";

// --- protocol plumbing -------------------------------------------------------

let parentOrigin: string | null = null;
let appName = "This app";

function send(kind: string, extra: Record<string, unknown>): void {
  window.parent.postMessage({ channel: FIKEY_CHANNEL, kind, ...extra }, parentOrigin ?? "*");
}
const respond = (id: number, result?: unknown, error?: string) => send("response", { id, result, error });
const emit = (event: string, data?: unknown) => send("event", { event, data });
const show = () => send("control", { action: "show" });
const hide = () => send("control", { action: "hide" });

// --- UI --------------------------------------------------------------------

const panel = createPanel({ name: "Fikey", logo: "F", onClose: () => cancelCurrent?.() });
document.getElementById("wallet")!.append(panel.element);

let cancelCurrent: (() => void) | null = null;

/** Render an interactive screen; resolves on user action, rejects on close. */
function ask<T>(render: (resolve: (v: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    cancelCurrent = () => {
      cancelCurrent = null;
      hide();
      reject(new Error("cancelled"));
    };
    render((value) => {
      cancelCurrent = null;
      resolve(value);
    });
  });
}

// --- wallet state ------------------------------------------------------------

let keys: Keys | null = null;
let sessionId: string | undefined;
let sessionCap = 0n;
let sessionExpiry = 0;

function account(): FikeyAccount {
  return { address: keys!.ownerAddress };
}

function sessionStatus(): FikeySession {
  if (!sessionId) {
    return { active: false, cap: "0", spent: "0", remaining: "0", expiresAt: 0 };
  }
  const s = getStatus(sessionId);
  const remaining = s.remainingBudget;
  return {
    active: s.channelState === "open",
    cap: sessionCap.toString(),
    spent: (sessionCap - remaining).toString(),
    remaining: remaining.toString(),
    expiresAt: sessionExpiry,
  };
}

// --- handlers ----------------------------------------------------------------

async function handleConnect(id: number): Promise<void> {
  keys = await ensureKeys();
  show();
  try {
    await ask<void>((resolve) => {
      const status = createStatusPill();
      status.set("none", "Not connected", shortAddress(keys!.ownerAddress));
      panel.show(
        createHeading(`Connect to ${appName}`, "This app is requesting your Fikey wallet. It will see your address, never your keys."),
        status.element,
        createButton({ label: "Connect", variant: "primary", large: true, onClick: () => resolve() }),
      );
    });
    hide();
    emit("account", account());
    respond(id, account());
  } catch {
    respond(id, undefined, "connection rejected");
  }
}

async function ensureFunded(): Promise<void> {
  for (;;) {
    const balance = await ownerBalance(keys!.ownerPrivateKey);
    if (balance >= MIN_OWNER_BALANCE) return;
    await ask<void>((resolve) => {
      // Full, selectable address box - one click selects the whole thing, so
      // it's copyable even when the clipboard API is blocked inside the
      // cross-origin iframe. Cmd/Ctrl+C after the auto-select always works.
      const addrBox = document.createElement("div");
      addrBox.className = "fk-address-box fk-mono";
      addrBox.textContent = keys!.ownerAddress;
      addrBox.title = "Click to select, then copy";
      const selectAddr = () => {
        const range = document.createRange();
        range.selectNodeContents(addrBox);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      };
      addrBox.addEventListener("click", selectAddr);

      const copyAddress = async () => {
        try {
          await navigator.clipboard.writeText(keys!.ownerAddress);
          toast("Address copied", { kind: "success" });
        } catch {
          selectAddr();
          toast("Selected — press Cmd/Ctrl+C to copy", { kind: "info", durationMs: 4000 });
        }
      };

      const rows = createRowList();
      rows.set([
        { label: "Balance", value: `${formatCkb(balance)} CKB` },
        { label: "Needed", value: `${formatCkb(MIN_OWNER_BALANCE)} CKB` },
      ]);
      const copyBtn = createButton({ label: "Copy address", variant: "ghost", onClick: () => void copyAddress() });
      const faucetBtn = createButton({
        label: "Open testnet faucet", variant: "ghost",
        onClick: () => { void copyAddress(); window.open(EXTERNAL_FAUCET_URL, "_blank"); },
      });
      const topupBtn = createButton({
        label: "Instant top-up (testnet)", variant: "ghost",
        onClick: async () => {
          topupBtn.disabled = true;
          topupBtn.textContent = "Topping up...";
          try {
            const res = await fetch("/api/topup", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ address: keys!.ownerAddress }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error ?? "top-up failed");
            toast("Topped up", { kind: "success" });
            resolve(); // re-checks balance in the ensureFunded loop
          } catch (error) {
            toast((error as Error).message, { kind: "error", durationMs: 5000 });
            topupBtn.disabled = false;
            topupBtn.textContent = "Instant top-up (testnet)";
          }
        },
      });

      const addrLabel = document.createElement("div");
      addrLabel.className = "fk-field-label";
      addrLabel.textContent = "Your wallet address";

      panel.show(
        createHeading("Fund your wallet", "Add testnet CKB to your own address from the public faucet, then continue. Your funds stay yours."),
        addrLabel,
        addrBox,
        copyBtn,
        rows.element,
        createButton({ label: "I've funded — check again", variant: "primary", large: true, onClick: () => resolve() }),
        faucetBtn,
        topupBtn,
      );
    });
  }
}

async function handleStartSession(id: number, rawParams: unknown): Promise<void> {
  if (sessionId) { respond(id, sessionStatus()); return; }
  keys = await ensureKeys();
  const params = (rawParams ?? {}) as StartSessionParams;
  const cap = params.capCkb ? BigInt(Math.round(params.capCkb)) * 100_000_000n : DEFAULT_CAP_SHANNONS;
  const hours = params.hours ?? DEFAULT_SESSION_HOURS;
  const receiverPubkey = params.receiverPubkey ?? DEFAULT_RECEIVER_PUBKEY;
  const expiresAt = Date.now() + hours * 3_600_000;

  show();
  try {
    await ensureFunded();

    // Approval screen
    await ask<void>((resolve) => {
      const rows = createRowList();
      rows.set([
        { label: "Spending limit", value: `${formatCkb(cap)} CKB` },
        { label: "Valid for", value: `${hours} hour${hours === 1 ? "" : "s"}` },
        { label: "Network", value: "CKB testnet" },
      ]);
      const actions = document.createElement("div");
      actions.className = "fk-modal-actions";
      actions.append(
        createButton({ label: "Deny", variant: "ghost", onClick: () => cancelCurrent?.() }),
        createButton({ label: "Approve", variant: "primary", onClick: () => resolve() }),
      );
      panel.show(
        createHeading(`${appName} wants a session`, "Approve once. Every payment afterward is silent and can never exceed this limit — enforced on-chain."),
        rows.element,
        actions,
        Object.assign(document.createElement("p"), {
          className: "fk-modal-fineprint",
          textContent: "Funds move into your own vault cell. You can reclaim everything with your owner key at any time.",
        }),
      );
    });

    // Create vault (owner-signed) + open the channel (session-signed)
    const feed = createStatusFeed();
    panel.show(
      createHeading("Opening your session", "Creating your on-chain vault and payment channel. This takes a minute or two on testnet."),
      feed.element,
    );
    feed.push("Locking funds into your vault...");
    const { vault } = await createVaultCell({
      ownerPrivateKey: keys.ownerPrivateKey,
      ownerPubkeyHash: keys.ownerPubkeyHash,
      sessionPubkeyHash: keys.sessionPubkeyHash,
      capShannons: cap,
      expiryMs: BigInt(expiresAt),
    });

    const session = await createSession({
      nodeUrl: FIBER_NODE_URL,
      ckbRpcUrl: CKB_RPC_URL,
      peerPubkey: receiverPubkey,
      sessionPrivateKey: keys.sessionPrivateKey,
      vault,
      fundingAmount: FUNDING_AMOUNT,
      onProgress: (m) => feed.push(m),
    });
    if (session.status !== "open") throw new Error("channel did not open in time");

    sessionId = session.id;
    sessionCap = cap;
    sessionExpiry = expiresAt;
    feed.done("Session ready.");
    hide();
    emit("session", sessionStatus());
    respond(id, sessionStatus());
  } catch (error) {
    hide();
    respond(id, undefined, (error as Error).message === "cancelled" ? "session declined" : (error as Error).message);
  }
}

async function handlePay(id: number, rawParams: unknown): Promise<void> {
  const params = (rawParams ?? {}) as PayParams;
  if (!sessionId) { respond(id, { ok: false, error: "no active session" } satisfies PayResult); return; }
  if (!params.invoice) { respond(id, { ok: false, error: "missing invoice" } satisfies PayResult); return; }
  try {
    const started = performance.now();
    const result = await sdkPay(sessionId, params.invoice);
    const ms = Math.round(performance.now() - started);
    if (result.status !== "Success") throw new Error(result.error ?? "payment failed");
    emit("session", sessionStatus());
    respond(id, { ok: true, ms } satisfies PayResult);
  } catch (error) {
    respond(id, { ok: false, error: (error as Error).message } satisfies PayResult);
  }
}

async function handleCashOut(id: number): Promise<void> {
  if (!sessionId) { respond(id, {} satisfies CashOutResult); return; }
  show();
  try {
    const feed = createStatusFeed();
    const tile = createTile({ eyebrow: "Cashing out", amountLabel: "" });
    tile.amount.set(formatCkb(getStatus(sessionId).remainingBudget), "CKB", "settling to your address");
    panel.show(createHeading("Cash out", "Cooperatively closing your channel and returning the balance to your address."), tile.element, feed.element);
    await closeSession(sessionId, (m) => feed.push(m));
    feed.done("Settled on-chain.");
    const settlementTx = await findSettlementTx(keys!.ownerPubkeyHash);
    sessionId = undefined;
    sessionCap = 0n;
    hide();
    emit("session", sessionStatus());
    respond(id, { settlementTx } satisfies CashOutResult);
  } catch (error) {
    hide();
    respond(id, undefined, (error as Error).message);
  }
}

/** Newest live cell on the owner's standard lock = the settlement output. */
async function findSettlementTx(ownerPubkeyHash: string): Promise<string | undefined> {
  const res = await fetch(CKB_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: Date.now(), jsonrpc: "2.0", method: "get_cells",
      params: [
        { script: { code_hash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hash_type: "type", args: ownerPubkeyHash }, script_type: "lock", script_search_mode: "exact" },
        "desc", "0x1", null,
      ],
    }),
  });
  const data = (await res.json()) as { result?: { objects: { out_point: { tx_hash: string } }[] } };
  return data.result?.objects?.[0]?.out_point.tx_hash;
}

// --- shared: address box + copy ---------------------------------------------

function copyableAddress(address: string): { nodes: HTMLElement[]; copyBtn: HTMLButtonElement } {
  const label = document.createElement("div");
  label.className = "fk-field-label";
  label.textContent = "Your wallet address";

  const box = document.createElement("div");
  box.className = "fk-address-box fk-mono";
  box.textContent = address;
  box.title = "Click to select, then copy";
  const selectAddr = () => {
    const range = document.createRange();
    range.selectNodeContents(box);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };
  box.addEventListener("click", selectAddr);

  const copyBtn = createButton({
    label: "Copy address", variant: "ghost",
    onClick: async () => {
      try {
        await navigator.clipboard.writeText(address);
        toast("Address copied", { kind: "success" });
      } catch {
        selectAddr();
        toast("Selected — press Cmd/Ctrl+C to copy", { kind: "info", durationMs: 4000 });
      }
    },
  });

  return { nodes: [label, box], copyBtn };
}

// --- standalone dashboard (wallet opened directly, not embedded in a game) ---

async function renderDashboard(): Promise<void> {
  keys = await ensureKeys();
  const balance = await ownerBalance(keys.ownerPrivateKey).catch(() => 0n);

  const tile = createTile({ eyebrow: "Balance", amountLabel: "" });
  tile.amount.set(formatCkb(balance), "CKB", "CKB testnet");

  const { nodes: addrNodes, copyBtn } = copyableAddress(keys.ownerAddress);

  const status = createStatusPill();
  if (sessionId) status.set("live", "Session active", shortAddress(keys.ownerAddress));
  else status.set("closed", "No active session", shortAddress(keys.ownerAddress));

  const refreshBtn = createButton({
    label: "Refresh", variant: "ghost",
    onClick: () => void renderDashboard(),
  });
  const faucetBtn = createButton({
    label: "Open testnet faucet", variant: "ghost",
    onClick: () => { void navigator.clipboard?.writeText(keys!.ownerAddress).catch(() => {}); window.open(EXTERNAL_FAUCET_URL, "_blank"); },
  });
  const topupBtn = createButton({
    label: "Instant top-up (testnet)", variant: "primary",
    onClick: async () => {
      topupBtn.disabled = true;
      topupBtn.textContent = "Topping up...";
      try {
        const res = await fetch("/api/topup", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: keys!.ownerAddress }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "top-up failed");
        toast(`Received ${data.amountCkb} CKB`, { kind: "success" });
        void renderDashboard();
      } catch (error) {
        toast((error as Error).message, { kind: "error", durationMs: 5000 });
        topupBtn.disabled = false;
        topupBtn.textContent = "Instant top-up (testnet)";
      }
    },
  });

  const actions = document.createElement("div");
  actions.className = "fk-modal-actions";
  actions.append(refreshBtn, faucetBtn);

  panel.show(
    createHeading("Fikey Wallet", "Your self-custodial game wallet. Games connect to this — your keys never leave it."),
    tile.element,
    ...addrNodes,
    copyBtn,
    topupBtn,
    actions,
    status.element,
    Object.assign(document.createElement("p"), {
      className: "fk-modal-fineprint",
      textContent: "Fund this address, then open any Fikey-enabled game and click Connect. This wallet lives only in this browser.",
    }),
  );
}

// --- boot --------------------------------------------------------------------

const isEmbedded = window.self !== window.top;

if (isEmbedded) {
  window.addEventListener("message", (event: MessageEvent) => {
    if (!isFikeyMessage(event.data) || event.data.kind !== "request") return;
    const msg = event.data;

    if (msg.method === "init") {
      const params = (msg.params ?? {}) as { origin?: string; appName?: string };
      parentOrigin = params.origin ?? event.origin;
      if (params.appName) appName = params.appName;
      respond(msg.id, { ok: true });
      return;
    }
    // Enforce the registered parent origin for everything else.
    if (parentOrigin && event.origin !== parentOrigin) return;

    const dispatch: Record<Exclude<FikeyMethod, "init">, () => void> = {
      connect: () => void handleConnect(msg.id),
      getAccount: () => respond(msg.id, keys ? account() : null),
      startSession: () => void handleStartSession(msg.id, msg.params),
      pay: () => void handlePay(msg.id, msg.params),
      cashOut: () => void handleCashOut(msg.id),
      disconnect: () => { sessionId = undefined; sessionCap = 0n; respond(msg.id, { ok: true }); },
    };
    dispatch[msg.method as Exclude<FikeyMethod, "init">]?.();
  });

  // Idle splash + announce readiness to the embedding game.
  panel.show(
    createHeading("Fikey Wallet", "Your instant, self-custodial game wallet."),
    Object.assign(document.createElement("p"), { className: "fk-panel-sub", textContent: "Waiting for an app to connect..." }),
  );
  send("control", { action: "ready" });
} else {
  // Opened directly: full, freely-interactive wallet dashboard.
  void renderDashboard();
}
