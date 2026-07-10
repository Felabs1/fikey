/**
 * Fikey Kit - embeddable UI components for games using the Fikey session
 * wallet. Vanilla TS factories over plain DOM; pair with kit.css
 * (`import "@fikey/kit/styles.css"`). Glassmorphic wallet-modal design
 * language: panel shell + stepper + gradient CTAs. Everything user-facing
 * speaks CKB and plain language - never shannons, invoices, or channels.
 */

const SHANNONS_PER_CKB = 100_000_000n;

/** Render shannons as a human CKB string ("249.99" - trims trailing zeros). */
export function formatCkb(shannons: bigint, maxDecimals = 2): string {
  const whole = shannons / SHANNONS_PER_CKB;
  const frac = shannons % SHANNONS_PER_CKB;
  if (frac === 0n || maxDecimals === 0) return whole.toString();
  const fracStr = frac.toString().padStart(8, "0").slice(0, maxDecimals).replace(/0+$/, "");
  return fracStr ? `${whole}.${fracStr}` : whole.toString();
}

/** Shorten an address/hash for display: ckt1qzda...50xws */
export function shortAddress(value: string, head = 8, tail = 5): string {
  return value.length <= head + tail + 3 ? value : `${value.slice(0, head)}...${value.slice(-tail)}`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// Panel - the wallet modal shell: gradient logo badge, name, optional close.
// ---------------------------------------------------------------------------

export interface PanelOptions {
  name?: string;
  logo?: string;
  onClose?: () => void;
}

export interface Panel {
  element: HTMLElement;
  /** Content area - append screens/sections here. */
  body: HTMLElement;
  /** Replace body content with the given nodes. */
  show(...nodes: (HTMLElement | string)[]): void;
}

export function createPanel(options: PanelOptions = {}): Panel {
  const panel = el("div", "fk-panel");

  const head = el("div", "fk-panel-head");
  head.append(el("div", "fk-logo-badge", options.logo ?? "⚡"));
  head.append(el("span", "fk-panel-name", options.name ?? "Fikey"));
  if (options.onClose) {
    const close = el("button", "fk-panel-close", "✕");
    close.addEventListener("click", options.onClose);
    head.append(close);
  }
  panel.append(head);

  const body = el("div", "fk-stack");
  panel.append(body);

  return {
    element: panel,
    body,
    show(...nodes) {
      body.textContent = "";
      body.append(...nodes);
    },
  };
}

/** Screen heading inside a panel: title + optional subtitle. */
export function createHeading(title: string, subtitle?: string): HTMLElement {
  const wrap = el("div");
  wrap.append(el("h2", "fk-panel-title", title));
  if (subtitle) wrap.append(el("p", "fk-panel-sub", subtitle));
  return wrap;
}

// ---------------------------------------------------------------------------
// Stepper - Connect → Approve → Play → Cash out
// ---------------------------------------------------------------------------

export interface Stepper {
  element: HTMLElement;
  /** Mark steps before `index` done, `index` active, rest upcoming. */
  set(index: number): void;
}

export function createStepper(steps: { label: string; icon?: string }[]): Stepper {
  const wrap = el("div", "fk-steps");
  const nodes = steps.map((step) => {
    const pill = el("span", "fk-step");
    const icon = el("span", "fk-step-icon", step.icon ?? "");
    pill.append(icon, el("span", undefined, step.label));
    wrap.append(pill);
    return { pill, icon, defaultIcon: step.icon ?? "" };
  });

  return {
    element: wrap,
    set(index) {
      nodes.forEach((node, i) => {
        node.pill.className = "fk-step";
        if (i < index) {
          node.pill.classList.add("fk-step--done");
          node.icon.textContent = "✓";
        } else {
          if (i === index) node.pill.classList.add("fk-step--active");
          node.icon.textContent = node.defaultIcon;
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Feature tile - eyebrow + LIVE badge + big amount ("Buy-in 0.05 ETH" style)
// ---------------------------------------------------------------------------

export interface AmountDisplay {
  element: HTMLElement;
  set(value: string, unit?: string, approx?: string): void;
}

export function createAmount(label?: string): AmountDisplay {
  const wrap = el("div", "fk-stack");
  wrap.style.gap = "2px";
  if (label) wrap.append(el("div", "fk-amount-label", label));
  const line = el("div", "fk-amount");
  const value = el("span", "fk-amount-value", "—");
  const unit = el("span", "fk-amount-unit", "");
  line.append(value, unit);
  const approx = el("div", "fk-amount-approx", "");
  wrap.append(line, approx);
  return {
    element: wrap,
    set(v, u = "CKB", a = "") {
      value.textContent = v;
      unit.textContent = u;
      approx.textContent = a;
      approx.classList.toggle("fk-hidden", !a);
    },
  };
}

export interface TileOptions {
  eyebrow: string;
  badge?: string;
  badgeLive?: boolean;
  amountLabel?: string;
}

export interface Tile {
  element: HTMLElement;
  amount: AmountDisplay;
  setBadge(text: string, live?: boolean): void;
}

export function createTile(options: TileOptions): Tile {
  const tile = el("div", "fk-tile");
  const head = el("div", "fk-tile-head");
  head.append(el("span", "fk-tile-eyebrow", options.eyebrow));
  const badge = el("span", "fk-badge", options.badge ?? "");
  badge.classList.toggle("fk-hidden", !options.badge);
  if (options.badgeLive) badge.classList.add("fk-badge--live");
  head.append(badge);
  tile.append(head);

  const amount = createAmount(options.amountLabel);
  tile.append(amount.element);

  return {
    element: tile,
    amount,
    setBadge(text, live = false) {
      badge.textContent = text;
      badge.classList.toggle("fk-hidden", !text);
      badge.classList.toggle("fk-badge--live", live);
    },
  };
}

// ---------------------------------------------------------------------------
// Stat tiles - Pot / Blinds / Seat row
// ---------------------------------------------------------------------------

export interface StatTiles {
  element: HTMLElement;
  set(stats: { label: string; value: string }[]): void;
}

export function createStatTiles(): StatTiles {
  const wrap = el("div", "fk-stats");
  return {
    element: wrap,
    set(stats) {
      wrap.textContent = "";
      for (const stat of stats) {
        const tile = el("div", "fk-stat");
        tile.append(el("div", "fk-stat-label", stat.label));
        tile.append(el("div", "fk-stat-value", stat.value));
        wrap.append(tile);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Row list - To / Network fee / Arrives in
// ---------------------------------------------------------------------------

export interface RowList {
  element: HTMLElement;
  set(rows: { label: string; value: string; mono?: boolean }[]): void;
}

export function createRowList(): RowList {
  const wrap = el("div", "fk-rows");
  return {
    element: wrap,
    set(rows) {
      wrap.textContent = "";
      for (const row of rows) {
        const item = el("div", "fk-rows-item");
        item.append(el("span", "fk-rows-label", row.label));
        const value = el("span", "fk-rows-value", row.value);
        if (row.mono) value.classList.add("fk-mono");
        item.append(value);
        wrap.append(item);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

export interface ButtonOptions {
  label: string;
  variant?: "gradient" | "ghost" | "danger" | "default";
  large?: boolean;
  small?: boolean;
  onClick?: (event: MouseEvent) => void;
}

export function createButton(options: ButtonOptions): HTMLButtonElement {
  const btn = el("button", "fk-btn", options.label);
  if (options.variant && options.variant !== "default") btn.classList.add(`fk-btn--${options.variant}`);
  if (options.large) btn.classList.add("fk-btn--lg");
  if (options.small) btn.classList.add("fk-btn--sm");
  if (options.onClick) btn.addEventListener("click", options.onClick);
  return btn;
}

// ---------------------------------------------------------------------------
// Status pill - "● Session active        ckt1qz…xsdx"
// ---------------------------------------------------------------------------

export type StatusState = "live" | "pending" | "closed" | "none";

export interface StatusPill {
  element: HTMLElement;
  set(state: StatusState, label: string, detail?: string): void;
}

export function createStatusPill(): StatusPill {
  const pill = el("div", "fk-status-pill");
  const dot = el("span", "fk-status-dot");
  const label = el("span", "fk-status-label", "No session");
  const detail = el("span", "fk-status-detail", "");
  pill.append(dot, label, detail);
  return {
    element: pill,
    set(state, labelText, detailText = "") {
      pill.className = "fk-status-pill";
      if (state !== "none") pill.classList.add(`fk-status-pill--${state}`);
      label.textContent = labelText;
      detail.textContent = detailText;
    },
  };
}

// ---------------------------------------------------------------------------
// Budget bar
// ---------------------------------------------------------------------------

export interface BudgetBar {
  element: HTMLElement;
  /** Update remaining vs total budget (both in shannons). */
  set(remaining: bigint, total: bigint): void;
}

export function createBudgetBar(title = "Session budget"): BudgetBar {
  const wrap = el("div", "fk-budget");
  const head = el("div", "fk-budget-head");
  head.append(el("span", "fk-budget-title", title));
  const amount = el("span", "fk-budget-amount", "—");
  head.append(amount);
  const track = el("div", "fk-budget-track");
  const fill = el("div", "fk-budget-fill");
  fill.style.width = "0%";
  track.append(fill);
  wrap.append(head, track);

  return {
    element: wrap,
    set(remaining, total) {
      const pct = total > 0n ? Number((remaining * 10_000n) / total) / 100 : 0;
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      wrap.classList.toggle("fk-budget--low", pct < 20);
      amount.textContent = "";
      amount.append(`${formatCkb(remaining)} `);
      amount.append(el("small", undefined, `/ ${formatCkb(total)} CKB`));
    },
  };
}

// ---------------------------------------------------------------------------
// Session approval modal - THE popup. One approval per session.
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  appName: string;
  /** Spending cap in shannons. */
  cap: bigint;
  /** Session expiry (ms since epoch). Far-future values render as "No expiry". */
  expiresAt: number;
  /** Optional extra rows, e.g. { Network: "CKB testnet" }. */
  details?: Record<string, string>;
}

/**
 * Shows the session-approval modal and resolves true (Approve) or false
 * (Deny). This is the single moment of user consent - everything the
 * session does afterward is bounded by what's shown here, enforced by the
 * on-chain vault script.
 */
export function requestApproval(request: ApprovalRequest): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = el("div", "fk-modal-backdrop");
    const holder = el("div", "fk-modal");

    const finish = (approved: boolean) => {
      backdrop.remove();
      resolve(approved);
    };

    const panel = createPanel({ onClose: () => finish(false) });

    panel.body.append(
      createHeading(
        `${request.appName} requests a session`,
        "Approve once - then play with no further prompts. These limits are enforced on-chain.",
      ),
    );

    const rows = createRowList();
    const farFuture = request.expiresAt > Date.now() + 1000 * 60 * 60 * 24 * 365 * 10;
    rows.set([
      { label: "Spending limit", value: `${formatCkb(request.cap)} CKB` },
      { label: "Valid until", value: farFuture ? "No expiry" : new Date(request.expiresAt).toLocaleString() },
      ...Object.entries(request.details ?? {}).map(([label, value]) => ({ label, value })),
    ]);
    panel.body.append(rows.element);

    const actions = el("div", "fk-modal-actions");
    actions.append(createButton({ label: "Deny", variant: "ghost", onClick: () => finish(false) }));
    actions.append(createButton({ label: "Approve", variant: "gradient", onClick: () => finish(true) }));
    panel.body.append(actions);

    panel.body.append(
      el(
        "p",
        "fk-modal-fineprint",
        "Your funds stay in your own on-chain vault. This app can never spend more than the limit above, and you can reclaim everything with your owner key at any time.",
      ),
    );

    holder.append(panel.element);
    backdrop.append(holder);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) finish(false);
    });
    document.body.append(backdrop);
  });
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

export type ToastKind = "success" | "error" | "info";

let toastContainer: HTMLElement | undefined;

function toastRoot(): HTMLElement {
  if (!toastContainer || !toastContainer.isConnected) {
    toastContainer = el("div", "fk-toasts");
    document.body.append(toastContainer);
  }
  return toastContainer;
}

export interface ToastOptions {
  kind?: ToastKind;
  /** Right-aligned amount, e.g. "-0.1 CKB". */
  amount?: string;
  durationMs?: number;
}

export function toast(message: string, options: ToastOptions = {}): void {
  const node = el("div", `fk-toast fk-toast--${options.kind ?? "info"}`);
  node.append(el("span", "fk-toast-dot"));
  node.append(el("span", undefined, message));
  if (options.amount) node.append(el("span", "fk-toast-amount", options.amount));
  toastRoot().append(node);
  const ttl = options.durationMs ?? 3200;
  setTimeout(() => {
    node.classList.add("fk-toast--leaving");
    setTimeout(() => node.remove(), 320);
  }, ttl);
}

// ---------------------------------------------------------------------------
// Status feed - streams SDK onProgress into a tidy checklist.
// ---------------------------------------------------------------------------

export interface StatusFeed {
  element: HTMLElement;
  /** Append a new in-progress line; the previous active line is marked done. */
  push(message: string): void;
  /** Mark the current active line (and the whole feed) finished. */
  done(finalMessage?: string): void;
  clear(): void;
}

export function createStatusFeed(): StatusFeed {
  const wrap = el("div", "fk-feed");
  let active: HTMLElement | undefined;

  const settleActive = () => {
    if (!active) return;
    active.classList.remove("fk-feed-line--active");
    active.classList.add("fk-feed-line--done");
    const spinner = active.querySelector(".fk-spinner");
    if (spinner) spinner.replaceWith(el("span", "fk-feed-tick", "✓"));
    active = undefined;
  };

  return {
    element: wrap,
    push(message) {
      settleActive();
      const line = el("div", "fk-feed-line fk-feed-line--active");
      line.append(el("span", "fk-spinner"));
      line.append(el("span", undefined, message));
      wrap.append(line);
      active = line;
    },
    done(finalMessage) {
      settleActive();
      if (finalMessage) {
        const line = el("div", "fk-feed-line fk-feed-line--done");
        line.append(el("span", "fk-feed-tick", "✓"));
        line.append(el("span", undefined, finalMessage));
        wrap.append(line);
      }
    },
    clear() {
      active = undefined;
      wrap.textContent = "";
    },
  };
}
