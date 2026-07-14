# Integrating Fikey

Fikey is a **non-custodial session wallet for CKB games**. A player approves a
spending limit **once**; after that, your game charges them per action (per
round, per life, per move) with **no wallet popups** — each charge is a real
Fiber Network micro-payment, and the player can never be charged more than the
limit they approved, because the limit is enforced by an on-chain lock script,
not by trust.

This guide is for **game / app developers** who want to accept Fikey payments.
You never handle the player's keys — those live in the Fikey **keychain**, a
wallet app hosted at its own origin and embedded in your page as an iframe
(the same model Cartridge uses on Starknet). Your game talks to it through a
tiny SDK, `@fikey/connect`.

---

## 1. The mental model

```
┌─────────────────────────────┐         ┌──────────────────────────────┐
│  YOUR GAME (your origin)     │         │  FIKEY KEYCHAIN (its origin) │
│                              │ iframe  │                              │
│  @fikey/connect  ───────────────────►  │  • holds the player's keys   │
│   • Connect button           │postMsg  │  • funds + creates the vault │
│   • request session          │ ◄─────► │  • opens the payment channel │
│   • fikey.pay({ invoice })   │         │  • signs, pays, settles      │
│                              │         │                              │
│  your receiver node issues   │         │  keys NEVER cross this line  │
│  the invoices you pay        │         │                              │
└─────────────────────────────┘         └──────────────────────────────┘
              │                                        │
              └────────────► Fikey relay ◄─────────────┘
                       (whitelisted RPC + faucet,
                        talks to the Fiber + CKB nodes)
```

Two sides, cleanly split:

- **Your game owns _receiving_.** You run (or share) a Fiber node that issues
  invoices. Charging a player = create an invoice for the amount, hand it to
  the wallet.
- **The Fikey keychain owns _spending_.** It holds the player's keys, funds
  their vault from their own balance, opens the channel, and pays your
  invoices. Your game's JavaScript can never read the keys — the browser's
  same-origin policy isolates the iframe.

---

## 2. Quick start

### Install

```sh
npm install @fikey/connect
```

### Wire up the four calls

```ts
import { createFikeyConnect } from "@fikey/connect";

const fikey = createFikeyConnect({
  walletUrl: "https://wallet.fikey.xyz", // the hosted keychain origin
  appName: "Quick Draw",                 // shown in the approval screen
});

// 1. Connect — opens the keychain, returns the player's address (no keys).
const account = await fikey.connect();
console.log("player:", account.address);

// 2. Start a session — the player approves a cap + expiry ONCE, in the
//    keychain. This funds their vault and opens the payment channel.
const session = await fikey.startSession({
  capCkb: 300,               // max the game may spend this session
  hours: 2,                  // session lifetime
  receiverPubkey: MY_NODE,   // your receiver node's pubkey (the payee)
});

// 3. Charge per action — create an invoice on YOUR receiver node, then pay it.
//    No popup: the session is pre-approved.
const invoice = await myBackend.createInvoice({ amountCkb: 0.1 });
const result = await fikey.pay({ invoice, amountCkb: 0.1 });
if (result.ok) grantThePlayerTheirRound();

// 4. Cash out — cooperatively closes the channel; the balance settles
//    on-chain to the player's own address.
const { settlementTx } = await fikey.cashOut();
```

That's the whole integration surface. Everything hard — key management,
funding, the vault lock script, channel lifecycle, signing — happens inside
the keychain.

---

## 3. API reference — `@fikey/connect`

### `createFikeyConnect(config): FikeyConnect`

| config field | type | notes |
|---|---|---|
| `walletUrl` | `string` | Origin of the hosted keychain. Dev: `http://localhost:5175`. |
| `appName?` | `string` | Displayed in the approval screen. Defaults to `document.title`. |

Injects a hidden iframe + overlay into your page and returns a `FikeyConnect`.

### `FikeyConnect`

| method | returns | shows UI? | description |
|---|---|---|---|
| `connect()` | `FikeyAccount` | yes | Creates/loads the player's wallet, returns `{ address }`. |
| `getAccount()` | `FikeyAccount \| null` | no | Current account, cached. |
| `startSession(params?)` | `FikeySession` | yes | Funds (if needed) + approval + opens the channel. |
| `pay(params)` | `PayResult` | **no** | Pays one invoice from the active session. Silent — this is the point. |
| `cashOut()` | `CashOutResult` | yes | Cooperative close; returns `{ settlementTx }`. |
| `disconnect()` | `void` | no | Drops the session locally. |
| `on(event, handler)` | `() => void` | — | `"account"` \| `"session"` \| `"progress"`. Returns an unsubscribe fn. |
| `destroy()` | `void` | — | Removes the iframe + listeners. |

Types:

```ts
interface FikeyAccount { address: string; }
interface FikeySession {
  active: boolean;
  cap: string;        // shannons, decimal string
  spent: string;
  remaining: string;
  expiresAt: number;  // ms epoch
}
interface StartSessionParams { capCkb?: number; hours?: number; receiverPubkey?: string; }
interface PayParams { invoice: string; amountCkb?: number; }
interface PayResult { ok: boolean; ms?: number; error?: string; }
interface CashOutResult { settlementTx?: string; }
```

Amounts crossing the iframe boundary are decimal **strings** of shannons
(1 CKB = 100,000,000 shannons) — `postMessage` can't carry `bigint`. Convert
with `BigInt(session.remaining)`.

### Live budget UI

```ts
fikey.on("session", (s) => {
  const { remaining, cap, spent } = s as FikeySession;
  budgetBar.set(BigInt(remaining), BigInt(cap));
});
```

---

## 4. Charging a player (invoices)

Fikey pays **Fiber invoices**. You create them on your own receiver node —
that's the money coming to you. One invoice per payment (they're single-use):

```ts
// your backend, calling your receiver Fiber node
const res = await fetch(RECEIVER_NODE_RPC, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    id: 1, jsonrpc: "2.0", method: "new_invoice",
    params: [{ amount: `0x${(amountCkb * 1e8).toString(16)}`, currency: "Fibt", description }],
  }),
});
const invoice = (await res.json()).result.invoice_address;
```

Then `await fikey.pay({ invoice })`. Do **not** put your receiver node's raw
RPC on the public internet — proxy it through a whitelist (see the relay,
below). The reference game creates invoices via the relay's `/rpc-receiver`.

---

## 5. Optional: the UI kit — `@fikey/kit`

If you want your game's own screens to match the wallet's look, `@fikey/kit`
ships the NOIR component set (`createPanel`, `createButton`, `createBudgetBar`,
`createStatusPill`, toasts, `formatCkb`, …) as framework-free factories plus
one stylesheet:

```ts
import "@fikey/kit/styles.css";
import { createBudgetBar, toast, formatCkb } from "@fikey/kit";
```

It's optional — `@fikey/connect` works with any UI.

---

## 6. Funding a wallet (external faucet)

Fikey is self-custodial: the player funds **their own address** and the
keychain spends from it. When a player starts a session with an empty wallet,
the keychain shows a **Fund** screen with their address and a link to the
public testnet faucet:

- Public faucet: <https://faucet.nervos.org/> — paste the address shown,
  request CKB (you need ~405 CKB for one session; request twice if the faucet
  caps lower).
- The keychain re-checks the balance and continues automatically once funded.

There is **no operator custody** in this path — the vault-creation transaction
is signed by the player's owner key in their browser. (A relay operator may
enable an `/api/topup` dev endpoint for fast testnet iteration; that's a
convenience, not the trust model.)

---

## 7. Hosting (operator guide)

> Concrete VPS runbook (Caddy + systemd + fnn release binary):
> [`DEPLOY.md`](./DEPLOY.md), with scripts under `deploy/`.

To run Fikey for your game you need three things online:

1. **Two Fiber nodes** — a payer node (opens channels, sends payments) and a
   receiver node (issues your invoices). For a single-operator demo both can
   be yours; in general the receiver is the game's, the payer is the wallet
   operator's.
2. **The relay** (`apps/relay`) — a small `node:http` service that:
   - proxies **only** a whitelist of RPC methods to the nodes and CKB L1
     (never expose a raw Fiber node RPC — it controls the node's funds),
   - hosts the built keychain + optional dev faucet,
   - env: `PORT`, `FIBER_NODE_URL`, `FIBER_RECEIVER_URL`, `CKB_RPC_URL`,
     `FAUCET_KEY_FILE`, `APP_DIST`.
3. **The keychain** (`apps/wallet`) — served at its own origin (the relay can
   serve it via `APP_DIST`, or host separately). This origin is what you pass
   as `walletUrl`.

```sh
# build everything
pnpm -r build

# run the relay (serves the wallet, proxies the nodes)
PORT=8790 \
FIBER_NODE_URL=http://127.0.0.1:8227 \
FIBER_RECEIVER_URL=http://127.0.0.1:8237 \
CKB_RPC_URL=https://testnet.ckbapp.dev/ \
APP_DIST=../wallet/dist \
node apps/relay/dist/server.js
```

Recommended split for a real deployment: **nodes + relay on a small VPS**
(a Fiber node is a stateful P2P process whose disk holds channel state — not a
fit for ephemeral serverless), and the static game + keychain builds on any
host (or served by the relay). A tunnel (cloudflared / ngrok) in front of a
dev machine works for a demo window.

---

## 8. Trust model — say this honestly

- **At rest (funds in the vault):** fully non-custodial. Spendable only by the
  owner key (any amount, anytime) or the session key (≤ the approved cap).
  Neither the game nor the operator holds either key.
- **During a session (funds in the channel):** bounded trust. Once ≤ cap is in
  a channel, the channel keys live on the operator's Fiber node, so the worst
  case — malicious operator, colluding game, Fiber misbehaving — is the loss
  of **that session's cap**, never the wallet balance.
- **At close:** settlement pays the player's **own** address, verifiable
  on-chain.

Two honest limits to disclose: (1) the on-chain expiry check is best-effort
(there is no trusted clock inside a CKB script — see `docs/RESEARCH.md`); the
**cap** is the hard guarantee. (2) Payments are one-directional (player →
game); payouts back to players are a designed extension, not built.

---

## 9. Reference implementation

- `apps/arcade` — a complete game (Quick Draw) using `@fikey/connect`. Read
  `src/main.ts` for the exact four-call flow.
- `apps/wallet` — the keychain. You don't modify this; you host it.
- `apps/relay` — the RPC whitelist + hosting.
- `packages/connect` — the SDK (`src/protocol.ts` is the full postMessage
  contract).
- `packages/vault-script` — the CKB lock script that enforces the cap/expiry.

Run the whole thing locally:

```sh
pnpm -r build
# terminal 1: relay (with a testnet faucet key for dev top-ups)
FAUCET_KEY_FILE=./faucet.key node apps/relay/dist/server.js
# terminal 2: keychain
pnpm --filter wallet dev      # http://localhost:5175
# terminal 3: the game
pnpm --filter arcade dev      # http://localhost:5174
```

Open the game, click **Connect wallet**.
