# Fikey

Fikey is a non-custodial **session wallet** for [Fiber Network](https://github.com/nervosnetwork/fiber)
(CKB's Lightning-style payment channel protocol). It works like Cartridge's
Controller on Starknet: a player creates a wallet in one click, approves a
capped/time-limited spending session, then makes instant background payments
with no approval popups, and can cash out anytime with funds returning to
their real key.

Built for the "Gone in 60ms: Fiber Network Infrastructure Hackathon".

## Architecture, in plain terms

There are three moving pieces:

1. **A vault lock script** (`packages/vault-script`, Rust/`ckb-std`) that
   holds the player's real CKB. It has two spending paths:
   - **Owner path** — the player's own key can move funds out at any time,
     with no cap. This is the "real" ownership of the funds.
   - **Session path** — a separate, disposable *session key* can move funds
     out too, but only before an expiry timestamp, and only up to a capacity
     cap on how much can leave the vault to a different lock. Sending change
     back to the vault itself is unrestricted.

2. **A session/queue layer** (`packages/session`, `packages/queue`,
   TypeScript) that opens a Fiber payment channel funded by the vault, and
   serializes payments through it one at a time — waiting for each payment to
   reach a terminal status before sending the next, since Fiber's channel
   protocol can't safely handle overlapping in-flight payments on a single
   channel.

3. **An SDK** (`packages/sdk`) that wraps the above into four calls —
   `createSession`, `pay`, `closeSession`, `getStatus` — meant to be as easy
   to integrate into a game or app as Cartridge's Controller is on Starknet.

### Trust model — stated honestly

- **Non-custodial at open and close.** The funding transaction that opens the
  channel, and the settlement transaction that closes it, are both
  transactions against the vault lock script. The player's real key (the
  owner path) can always reclaim funds from the vault directly, and the
  vault's own on-chain rules (not this app, not the session key) are what
  ultimately gate how much a session key can ever move out and by when.
- **Bounded trust during the session.** While a channel is open, individual
  payments inside it are *not* checked on-chain one by one — that's how
  payment channels work in general, and it's Fiber's protocol that provides
  the off-chain safety guarantees there, not this vault script. This app just
  makes sure the *session key itself* is capped and time-limited at the
  vault level, so the blast radius of a compromised or over-eager session
  key is bounded by `cap` and `expiry_ms`, not unlimited.
- This is **not** "fully trustless" in the sense of every payment being
  independently verified on-chain in real time — it's non-custodial fund
  ownership plus a capped, expiring delegation, which is the honest
  description of what the vault script enforces.

## Repo layout

```
packages/
  vault-script/   Rust CKB lock script (owner + session spending paths)
  queue/          ACK-aware payment queue for a single Fiber channel
  session/        Session lifecycle (create/pay/close/status) on top of queue
  sdk/            Public developer-facing wrapper around session + queue
apps/
  demo/           Minimal web UI demonstrating the full flow
docs/
  RESEARCH.md     Running log of open questions being resolved against
                  live Fiber testnet nodes and the ckb-auth API
```

## Status

This is a **scaffold**. Types and structure are in place; several pieces are
explicit stubs (see `docs/RESEARCH.md` and the `TODO` comments throughout,
especially `packages/vault-script/src/auth.rs` and the RPC request shapes in
`packages/queue/src/rpc.ts`) pending research and testing against live Fiber
testnet nodes.

## Getting started

```sh
pnpm install
pnpm --filter demo dev   # run the demo app
cargo check               # from packages/vault-script, type-checks the lock script
```
