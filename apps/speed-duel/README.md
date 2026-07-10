# Speed Duel

A typing-race game powered by Fikey session payments (see `docs/INTEGRATION.md`).
Every round costs 0.05 CKB, paid silently through the player's pre-approved
Fikey session — no popups.

Two modes, one arena:

- **Race the ghost** (solo) — beat a pacer that types at 40 WPM.
- **Race a player** (multiplayer) — live 1v1 over WebSocket: matchmaking, both
  players pay their entry, 3-2-1 countdown, first to finish the passage wins.

## Running in dev

Four processes (the first two are the shared Fikey stack):

```sh
# 1. relay (RPC whitelist + faucet)            :8790
FAUCET_KEY_FILE=./faucet.key node apps/relay/dist/server.js

# 2. the Fikey wallet keychain                 :5175
pnpm --filter wallet dev

# 3. the duel matchmaking server (multiplayer) :8791
pnpm --filter speed-duel dev:server

# 4. the game                                  :5176
pnpm --filter speed-duel dev
```

Open http://localhost:5176 — solo play needs only 1, 2, 4; multiplayer also
needs 3. To race yourself, open the game in a second tab or browser: both
tabs share the same wallet/session (fine — the duel server sequences the two
entry payments so they never collide on the channel).

## Multiplayer design notes

- `server/duel-server.ts` pairs players, picks the passage, and gates the race
  on both entries. Payments are requested **one player at a time** — two tabs
  sharing one wallet would otherwise fire concurrent payments on the same
  Fiber channel, which can collide at the TLC layer (docs/RESEARCH.md).
- The winner is the first `finish` message the server receives. "paid" is
  client-reported and trusted; a production deployment would verify invoice
  settlement against the receiver node and sanity-check progress rates.
- Both racers pay the 0.05 CKB entry to the game; there is no pot payout —
  payments are one-directional (player → game) in Fikey today
  (docs/INTEGRATION.md §8).
- In prod, `/duel` must be proxied (WebSocket-capable) to the duel server —
  the dev proxy lives in `vite.config.ts`.
