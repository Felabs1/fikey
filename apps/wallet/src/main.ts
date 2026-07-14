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
import {
  createSession, pay as sdkPay, closeSession, getStatus,
  setSessionStore, WebStorageSessionStore, resumeSessions, abandonSession,
  type Session, type PersistedSession,
} from "@fikey/sdk";
import { hasKeystore, createKeystore, unlockKeystore, clearKeystore, type Keys } from "./keys.js";

/** The channel counterparty is deployment state - resolve it from the relay,
 *  falling back to the static default when the relay doesn't expose it. */
let discoveredReceiverPubkey: string | undefined;
async function discoverReceiverPubkey(): Promise<string> {
  if (discoveredReceiverPubkey) return discoveredReceiverPubkey;
  try {
    const health = (await (await fetch("/api/health")).json()) as { receiverPubkey?: string | null };
    if (typeof health.receiverPubkey === "string" && health.receiverPubkey) {
      discoveredReceiverPubkey = health.receiverPubkey;
      return discoveredReceiverPubkey;
    }
  } catch {
    // relay unreachable - fall through to the static default
  }
  return DEFAULT_RECEIVER_PUBKEY;
}
import { ownerBalance, createVaultCell } from "./vault.js";
import {
  FIBER_NODE_URL, FIBER_RECEIVER_URL, CKB_RPC_URL, DEFAULT_RECEIVER_PUBKEY, FUNDING_AMOUNT,
  MIN_OWNER_BALANCE, DEFAULT_CAP_SHANNONS, DEFAULT_SESSION_HOURS,
  EXTERNAL_FAUCET_URL, EXPLORER_TX_URL,
} from "./config.js";

// Sessions must survive this frame: the channel a session opens outlives the
// page, and losing the channel id to a reload strands the vault's funded
// balance in a channel nothing will ever close. The session layer writes
// every recovery-relevant state change through this store the moment it
// happens (see @fikey/session store.ts) - same origin-isolation story as the
// keys themselves (keys.ts).
const sessionStore = new WebStorageSessionStore(localStorage);
setSessionStore(sessionStore);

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
let sessionChannelId: string | undefined;
let sessionPeer: string | undefined;
let sessionVaultArgs: string | undefined;
/** Recovered-but-dead sessions awaiting abandonSession (see restoreSessions). */
let staleSessions: Session[] = [];

function account(): FikeyAccount {
  return { address: keys!.ownerAddress };
}

// --- session recovery (survives reloads; contains no secrets) -----------------

/**
 * One-time migration of the pre-store single-slot descriptor
 * ("fikey.session.v1") into the session store, so sessions persisted by the
 * previous wallet build aren't orphaned by the switch. The old blob lacked
 * the vault code hash / cell deps - synthesize the same placeholders the old
 * resume path used (closeSession only reads vault.args, peer and nodeUrl).
 */
function migrateLegacySessionBlob(): void {
  const LEGACY_KEY = "fikey.session.v1";
  const raw = localStorage.getItem(LEGACY_KEY);
  if (!raw) return;
  try {
    const p = JSON.parse(raw) as {
      sessionId: string; channelId: string; spent: string;
      expiresAt: number; nodeUrl: string; peerPubkey: string; vaultArgs: string;
    };
    const record: PersistedSession = {
      id: p.sessionId,
      createdAt: Date.now(),
      status: "open", // resumeSessions reconciles against the node anyway
      channelId: p.channelId,
      spent: p.spent,
      nodeUrl: p.nodeUrl,
      ckbRpcUrl: CKB_RPC_URL,
      peerPubkey: p.peerPubkey,
      vault: { codeHash: "", hashType: "data2", args: p.vaultArgs, cellDeps: [] },
    };
    sessionStore.put(record);
  } catch {
    // Unreadable legacy blob - nothing recoverable in it.
  }
  localStorage.removeItem(LEGACY_KEY);
}

/**
 * Rebuild whatever the last page load left behind: a live channel becomes
 * the active session again (a reconnecting game's startSession/getSession
 * then reuses it instead of opening - and paying for - a second one), and
 * dead/stuck records queue up for abandonSession. resumeSessions reconciles
 * every record against list_channels, so the node stays the ground truth;
 * cap/expiry come back from the persisted vault args, matching what's
 * enforced on-chain. Needs no keys.
 */
async function restoreSessions(): Promise<void> {
  migrateLegacySessionBlob();
  try {
    const report = await resumeSessions();
    const live = report.resumed[0] ?? report.pending[0];
    if (live) {
      const record = sessionStore.list().find((r) => r.id === live.id);
      sessionId = live.id;
      sessionCap = live.cap;
      sessionExpiry = live.expiresAt;
      sessionChannelId = live.channelId;
      sessionPeer = record?.peerPubkey;
      sessionVaultArgs = record?.vault.args;
    }
    staleSessions = report.stale;
  } catch {
    // Node unreachable at boot - records stay persisted; nothing to restore yet.
  }
}

let restoreReady: Promise<void> = restoreSessions();

/** Clear stuck records (initiator + peer side - see abandonSession docs).
 *  Best-effort per record: one failed cleanup shouldn't block the others. */
async function clearStaleSessions(): Promise<number> {
  let cleared = 0;
  for (const stale of staleSessions) {
    try {
      await abandonSession(stale.id, { peerNodeUrl: FIBER_RECEIVER_URL });
      cleared += 1;
    } catch {
      // Channel still known to the node but abandon failed - keep the record.
    }
  }
  staleSessions = staleSessions.filter((s) => {
    try { return getStatus(s.id).channelState !== "closed"; } catch { return false; }
  });
  return cleared;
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

// --- authentication ----------------------------------------------------------

function passwordInput(placeholder: string): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "password";
  input.className = "fk-input";
  input.placeholder = placeholder;
  input.autocomplete = "off";
  return input;
}

function errorLine(): HTMLElement {
  const line = document.createElement("div");
  line.className = "fk-error";
  return line;
}

/** Render the create/unlock screen; resolves with keys, rejects if closed. */
function authFlow(): Promise<Keys> {
  return new Promise<Keys>((resolve, reject) => {
    cancelCurrent = () => { cancelCurrent = null; hide(); reject(new Error("cancelled")); };
    const done = (k: Keys) => { cancelCurrent = null; resolve(k); };

    const renderUnlock = () => {
      const input = passwordInput("Password");
      const err = errorLine();
      const submit = async () => {
        try {
          done(await unlockKeystore(input.value));
        } catch (e) {
          err.textContent = (e as Error).message;
          input.value = "";
          input.focus();
        }
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") void submit(); });
      const reset = createButton({
        label: "Reset wallet", variant: "ghost",
        onClick: () => {
          if (confirm("Erase this wallet and its keys from this browser? This cannot be undone.")) {
            clearKeystore();
            renderCreate();
          }
        },
      });
      panel.show(
        createHeading("Unlock your wallet", "Enter your password to access your Fikey wallet."),
        input, err,
        createButton({ label: "Unlock", variant: "primary", large: true, onClick: () => void submit() }),
        reset,
      );
      setTimeout(() => input.focus(), 0);
    };

    const renderCreate = () => {
      const pw = passwordInput("Choose a password");
      const pw2 = passwordInput("Confirm password");
      const err = errorLine();
      const submit = async () => {
        if (pw.value.length < 6) { err.textContent = "Use at least 6 characters."; return; }
        if (pw.value !== pw2.value) { err.textContent = "Passwords don't match."; return; }
        done(await createKeystore(pw.value));
      };
      pw2.addEventListener("keydown", (e) => { if (e.key === "Enter") void submit(); });
      panel.show(
        createHeading("Create your wallet", "Set a password. It encrypts your keys in this browser — nobody can recover it for you, so keep it safe."),
        pw, pw2, err,
        createButton({ label: "Create wallet", variant: "primary", large: true, onClick: () => void submit() }),
      );
      setTimeout(() => pw.focus(), 0);
    };

    if (hasKeystore()) renderUnlock();
    else renderCreate();
  });
}

/** Keys in memory if unlocked, otherwise run the auth flow. */
async function ensureUnlocked(): Promise<Keys> {
  if (keys) return keys;
  keys = await authFlow();
  return keys;
}

// --- handlers ----------------------------------------------------------------

async function handleConnect(id: number): Promise<void> {
  show();
  try {
    keys = await ensureUnlocked();
  } catch {
    hide();
    respond(id, undefined, "connection rejected");
    return;
  }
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
  // A session persisted by a previous page load may still be restoring -
  // never race it into opening (and paying for) a second channel.
  await restoreReady;
  if (sessionId) { respond(id, sessionStatus()); return; }
  show();
  try {
    keys = await ensureUnlocked();
  } catch {
    hide();
    respond(id, undefined, "session declined");
    return;
  }
  const params = (rawParams ?? {}) as StartSessionParams;
  const cap = params.capCkb ? BigInt(Math.round(params.capCkb)) * 100_000_000n : DEFAULT_CAP_SHANNONS;
  const hours = params.hours ?? DEFAULT_SESSION_HOURS;
  const receiverPubkey = params.receiverPubkey ?? (await discoverReceiverPubkey());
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
    if (staleSessions.length > 0) {
      // Best-effort: releases node-side funding reservations left by earlier
      // crashed/stuck opens before adding a new channel next to them.
      feed.push(`Clearing ${staleSessions.length} stuck session${staleSessions.length === 1 ? "" : "s"} from a previous run...`);
      await clearStaleSessions();
    }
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

    // Recovery-relevant state is already persisted by the session layer's
    // write-through; these locals only feed the UI + cash-out-while-locked.
    sessionId = session.id;
    sessionCap = cap;
    sessionExpiry = expiresAt;
    sessionChannelId = session.channelId;
    sessionPeer = receiverPubkey;
    sessionVaultArgs = vault.args;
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
  await restoreReady;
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
    // Owner hash comes from the vault args (offset 2..22), so cash-out works
    // for a resumed session even when the wallet is locked (keys === null).
    const ownerHash = sessionVaultArgs ? `0x${sessionVaultArgs.slice(6, 46)}` : keys!.ownerPubkeyHash;
    await closeSession(sessionId, (m) => feed.push(m)); // drops the persisted record on success
    feed.done("Settled on-chain.");
    const settlementTx = await findSettlementTx(ownerHash);
    sessionId = undefined;
    sessionCap = 0n;
    sessionChannelId = undefined;
    sessionPeer = undefined;
    sessionVaultArgs = undefined;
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
  if (!keys) keys = await ensureUnlocked();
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

  const lockBtn = createButton({
    label: "Lock", variant: "ghost",
    onClick: () => { keys = null; void bootDashboard(); },
  });

  const actions = document.createElement("div");
  actions.className = "fk-modal-actions";
  actions.append(refreshBtn, faucetBtn);

  const actions2 = document.createElement("div");
  actions2.className = "fk-modal-actions";
  if (sessionId) {
    actions2.append(createButton({
      label: "Cash out session", variant: "ghost",
      onClick: async () => {
        const feed = createStatusFeed();
        panel.show(createHeading("Cash out", "Closing your channel and settling to your address."), feed.element);
        try {
          const ownerHash = sessionVaultArgs ? `0x${sessionVaultArgs.slice(6, 46)}` : keys!.ownerPubkeyHash;
          await closeSession(sessionId!, (m) => feed.push(m)); // drops the persisted record on success
          const tx = await findSettlementTx(ownerHash);
          sessionId = undefined; sessionCap = 0n; sessionChannelId = undefined; sessionPeer = undefined; sessionVaultArgs = undefined;
          toast(tx ? "Cashed out — settled on-chain" : "Cashed out", { kind: "success" });
          void renderDashboard();
        } catch (e) {
          toast((e as Error).message, { kind: "error", durationMs: 6000 });
          void renderDashboard();
        }
      },
    }));
  }
  if (staleSessions.length > 0) {
    const clearBtn = createButton({
      label: `Clear ${staleSessions.length} stuck session${staleSessions.length === 1 ? "" : "s"}`,
      variant: "ghost",
      onClick: async () => {
        clearBtn.disabled = true;
        clearBtn.textContent = "Clearing...";
        const cleared = await clearStaleSessions();
        toast(cleared > 0 ? `Cleared ${cleared}` : "Could not clear - node still tracks the channel", { kind: cleared > 0 ? "success" : "error" });
        void renderDashboard();
      },
    });
    actions2.append(clearBtn);
  }
  actions2.append(lockBtn);

  panel.show(
    createHeading("Fikey Wallet", "Your self-custodial game wallet. Games connect to this — your keys never leave it."),
    tile.element,
    ...addrNodes,
    copyBtn,
    topupBtn,
    actions,
    actions2,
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
      getSession: () => void restoreReady.then(() => respond(msg.id, sessionStatus())),
      startSession: () => void handleStartSession(msg.id, msg.params),
      pay: () => void handlePay(msg.id, msg.params),
      cashOut: () => void handleCashOut(msg.id),
      // Disconnect detaches the game; it does NOT end the session. The
      // channel (and the player's balance in it) persists and is picked up
      // again by getSession/startSession - ending it is cashOut's job.
      disconnect: () => respond(msg.id, { ok: true }),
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
  // Opened directly: unlock (or create) then the full wallet dashboard.
  void bootDashboard();
}

async function bootDashboard(): Promise<void> {
  try {
    await ensureUnlocked();
    await restoreReady; // reflect any resumed session in the dashboard
    await renderDashboard();
  } catch {
    // Auth cancelled - re-show the unlock screen.
    void bootDashboard();
  }
}
