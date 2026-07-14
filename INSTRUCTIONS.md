# Holding a live Fikey session

A step-by-step script for running a live demo of Fikey — the non-custodial
session wallet for Fiber Network — with real remote participants. Everything
runs against the hosted stack; participants need **only a browser** (phone or
desktop), no extension, no funds, no crypto knowledge.

## Demo links

| What | Link |
|---|---|
| **Play — Speed Duel (share this one)** | https://157.230.48.69.sslip.io |
| Fikey keychain (the wallet, standalone) | https://157.230.48.69.sslip.io/wallet |
| Stack health check | https://157.230.48.69.sslip.io/api/health |
| CKB testnet explorer (verify vaults & settlements) | https://pudge.explorer.nervos.org |
| Vault lock script deployment | https://pudge.explorer.nervos.org/transaction/0x3ada53ced9686aa4a297dc55b1750b685d312c5c6de455e1ecd6bfa002b57b27 |
| Public CKB testnet faucet (backup funding) | https://faucet.nervos.org |
| Fiber Network (the protocol) | https://github.com/nervosnetwork/fiber |

## Hold a session in 60 seconds (TL;DR)

1. **Host:** check https://157.230.48.69.sslip.io/api/health says `"ok":true`.
2. **Everyone:** open https://157.230.48.69.sslip.io → **Connect wallet** →
   **Create wallet** → **Instant top-up (testnet)** → **Connect**.
3. **Everyone:** **Start a session** → **Approve** the capped spending limit
   → wait ~1 min for the channel to open.
4. **Duel:** both players click **Race a player** on a countdown → entry
   fees pay themselves through Fiber → type to win.
5. **Finish:** **Cash out** → **View settlement on explorer** — unspent
   funds are back at the player's own address, verifiably on-chain.

The detailed version of each step follows.

---

## Before the session (host checklist, ~2 minutes)

Run these from the repo on the operator machine:

```sh
# stack alive? expect {"ok":true,"faucet":true,...}
curl -s https://157.230.48.69.sslip.io/api/health

# nodes peered + funded? (payer/receiver should each show peers >= 1)
ssh root@157.230.48.69 'bash /opt/fikey/deploy/peer-nodes.sh'
ssh root@157.230.48.69 'node /opt/fikey/relay/node-addresses.mjs'
```

If anything is off: `ssh root@157.230.48.69 'systemctl status fnn-payer fnn-receiver fikey-relay fikey-duel caddy'` and see the Troubleshooting
section of [docs/DEPLOY.md](docs/DEPLOY.md).

Do one full dry-run yourself (steps below) the day of the demo — it confirms
vault provisioning, channel open, payments, and settlement end to end.

---

## Player walkthrough (share this part with participants)

### 1. Get a wallet (~30 seconds)

1. Open **https://157.230.48.69.sslip.io**.
2. Click **Connect wallet**.
3. In the Fikey window, choose **Create your wallet**, pick a password,
   click **Create wallet**. Your keys are generated *inside your browser* —
   the server never sees them.
4. On the **Fund your wallet** screen click **Instant top-up (testnet)** —
   the demo faucet sends you testnet CKB in a few seconds. (If it says to
   wait: the faucet allows one top-up per minute per IP — try again shortly.)
5. Click **Connect**.

### 2. Approve a session (one popup — the only one you'll ever see)

1. Back in the game, click **Start a session**.
2. The wallet shows the delegation you're granting: **Spending limit** (the
   cap) and **Valid for** (the expiry). This is enforced *on-chain* by the
   vault script — not by the game, not by the server.
3. Click **Approve** and wait ~30–60s while your vault funds a Fiber payment
   channel ("Opening your session").

From here every payment is instant and popup-free, and can never exceed the
cap you approved.

### 3. Play

- **Race the ghost** — solo round. Each round pays a tiny entry fee (0.05
  CKB) through your channel in the background; watch **Rounds / Spent**
  tick up with zero interruptions.
- **Race a player** — live 1v1. You enter matchmaking; the moment a second
  person anywhere in the world clicks the same button, you're paired. Both
  entry fees are paid through Fiber, then it's a raw typing race — first to
  finish the passage wins.

For a guaranteed 1v1 during a demo: count down ("3, 2, 1, click") so both
participants queue within the ~60-second matchmaking window. One person can
also demo it alone with a laptop + phone side by side.

### 4. Cash out (prove the non-custodial claim)

1. Click **Cash out** in the game (or **Cash out session** in the wallet).
2. The channel settles and your unspent balance returns to **your own
   address** on CKB testnet.
3. Click **View settlement on explorer** — the settlement transaction is
   public, on-chain proof that the remainder came back to the player.

---

## What to say while it runs (the honest pitch)

- The vault holding player funds is **non-custodial**: the player's own key
  can withdraw everything, any time, without asking anyone.
- The session key the game uses is **capped and expiring** — the vault's
  on-chain lock script enforces both, so the worst case of a malicious
  operator or game is losing the session cap, never the wallet.
- Payments settle through a real **Fiber payment channel** — that's why
  after the single approval, every round's payment is instant with no popup.

## Limits & known rough edges

- **One vault + one top-up per minute per IP** — a room of people behind one
  Wi-Fi NAT should stagger their signups.
- Session caps are limited to **300 CKB** on this demo faucet.
- Payments are one-directional (player → game); winner payouts are a
  designed extension, not built.
- If a channel open sticks past ~2 minutes, cash out and start a new
  session; if that fails, the host can recover it (see
  `docs/RESEARCH.md` operational learnings + `docs/DEPLOY.md`
  troubleshooting).
- Wallets are **per-browser** (localStorage). A cleared browser = a fresh
  wallet; funds in an old vault remain reclaimable with that browser's key,
  so don't clear storage mid-demo.

## If something breaks mid-demo (host)

```sh
# live logs, most useful first
ssh root@157.230.48.69 'journalctl -u fikey-relay -n 50 --no-pager'
ssh root@157.230.48.69 'journalctl -u fnn-payer -n 50 --no-pager'
ssh root@157.230.48.69 'journalctl -u fnn-receiver -n 50 --no-pager'
ssh root@157.230.48.69 'journalctl -u fikey-duel -n 50 --no-pager'

# blunt instrument: restart the app layer (safe; node state is untouched)
ssh root@157.230.48.69 'systemctl restart fikey-relay fikey-duel'
```

Code changes redeploy in one command: `bash deploy/deploy.sh root@157.230.48.69`.
