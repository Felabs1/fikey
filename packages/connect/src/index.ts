/**
 * @fikey/connect - the drop-in that lets any CKB game accept Fikey session
 * payments. Renders and controls the Fikey wallet keychain in a cross-origin
 * iframe; the game talks to it over a small postMessage protocol and never
 * sees the user's keys.
 *
 *   const fikey = createFikeyConnect({ walletUrl: "https://wallet.fikey.xyz" });
 *   await fikey.connect();                 // opens the keychain, returns the account
 *   await fikey.startSession({ capCkb: 300 });
 *   await fikey.pay({ invoice });          // no popup - the session is pre-approved
 *   await fikey.cashOut();
 *
 * See docs/INTEGRATION.md for the full guide.
 */
import {
  FIKEY_CHANNEL,
  isFikeyMessage,
  type FikeyAccount,
  type FikeyControl,
  type FikeyMethod,
  type FikeyResponse,
  type FikeySession,
  type StartSessionParams,
  type PayParams,
  type PayResult,
  type CashOutResult,
} from "./protocol.js";

export * from "./protocol.js";

export interface FikeyConnectConfig {
  /** Origin of the hosted Fikey wallet, e.g. "https://wallet.fikey.xyz" or "http://localhost:5175". */
  walletUrl: string;
  /** Shown to the user in the approval screen. Defaults to document.title. */
  appName?: string;
}

export interface FikeyConnect {
  connect(): Promise<FikeyAccount>;
  getAccount(): FikeyAccount | null;
  /** Current session status. Resumes a session that survived a page reload,
   *  without requiring the wallet to be unlocked (pay/cash-out are keyless). */
  getSession(): Promise<FikeySession>;
  startSession(params?: StartSessionParams): Promise<FikeySession>;
  pay(params: PayParams): Promise<PayResult>;
  cashOut(): Promise<CashOutResult>;
  disconnect(): void;
  /** Subscribe to wallet events ("account" | "session" | "progress"). */
  on(event: string, handler: (data: unknown) => void): () => void;
  /** Tear down the iframe + listeners. */
  destroy(): void;
}

export function createFikeyConnect(config: FikeyConnectConfig): FikeyConnect {
  // walletUrl may be relative (e.g. "/wallet" when the relay serves the
  // keychain build on the same origin as the game), so resolve against the
  // current page before taking the origin used for postMessage checks.
  const walletOrigin = new URL(config.walletUrl, location.href).origin;
  const appName = config.appName ?? document.title ?? "This app";

  // --- Overlay + iframe (injected into the game's DOM) ---
  const backdrop = document.createElement("div");
  Object.assign(backdrop.style, {
    position: "fixed",
    inset: "0",
    background: "rgba(4,4,6,0.72)",
    display: "none",
    alignItems: "center",
    justifyContent: "center",
    padding: "20px",
    zIndex: "2147483000",
  } satisfies Partial<CSSStyleDeclaration>);

  const iframe = document.createElement("iframe");
  iframe.src = config.walletUrl;
  iframe.allow = "clipboard-write";
  Object.assign(iframe.style, {
    width: "100%",
    maxWidth: "460px",
    height: "min(680px, 92vh)",
    border: "none",
    borderRadius: "20px",
    background: "transparent",
    boxShadow: "0 30px 80px rgba(0,0,0,0.6)",
  } satisfies Partial<CSSStyleDeclaration>);

  backdrop.append(iframe);
  document.body.append(backdrop);

  // --- Request/response plumbing ---
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  let ready = false;
  const readyWaiters: (() => void)[] = [];
  let account: FikeyAccount | null = null;

  const show = () => {
    backdrop.style.display = "flex";
  };
  const hide = () => {
    backdrop.style.display = "none";
  };

  const onMessage = (event: MessageEvent) => {
    if (event.origin !== walletOrigin) return;
    if (!isFikeyMessage(event.data)) return;
    const msg = event.data;

    if (msg.kind === "control") {
      const control = msg as FikeyControl;
      if (control.action === "ready") {
        ready = true;
        // handshake: tell the wallet who we are + our origin
        post("init", { appName, origin: window.location.origin });
        readyWaiters.splice(0).forEach((fn) => fn());
      } else if (control.action === "show") {
        show();
      } else if (control.action === "hide") {
        hide();
      }
      return;
    }

    if (msg.kind === "response") {
      const response = msg as FikeyResponse;
      const entry = pending.get(response.id);
      if (!entry) return;
      pending.delete(response.id);
      if (response.error) entry.reject(new Error(response.error));
      else entry.resolve(response.result);
      return;
    }

    if (msg.kind === "event") {
      if (msg.event === "account") account = (msg.data as FikeyAccount) ?? null;
      listeners.get(msg.event)?.forEach((fn) => fn(msg.data));
    }
  };
  window.addEventListener("message", onMessage);

  const whenReady = (): Promise<void> =>
    ready ? Promise.resolve() : new Promise((resolve) => readyWaiters.push(resolve));

  function post(method: FikeyMethod, params?: unknown): void {
    iframe.contentWindow?.postMessage(
      { channel: FIKEY_CHANNEL, kind: "request", id: 0, method, params },
      walletOrigin,
    );
  }

  async function request<T>(method: FikeyMethod, params?: unknown): Promise<T> {
    await whenReady();
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      iframe.contentWindow?.postMessage(
        { channel: FIKEY_CHANNEL, kind: "request", id, method, params },
        walletOrigin,
      );
    });
  }

  return {
    async connect() {
      account = await request<FikeyAccount>("connect");
      return account;
    },
    getAccount() {
      return account;
    },
    getSession() {
      return request<FikeySession>("getSession");
    },
    startSession(params) {
      return request<FikeySession>("startSession", params ?? {});
    },
    pay(params) {
      return request<PayResult>("pay", params);
    },
    cashOut() {
      return request<CashOutResult>("cashOut");
    },
    disconnect() {
      post("disconnect");
      account = null;
    },
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(handler);
      return () => set!.delete(handler);
    },
    destroy() {
      window.removeEventListener("message", onMessage);
      backdrop.remove();
      pending.clear();
      listeners.clear();
    },
  };
}
