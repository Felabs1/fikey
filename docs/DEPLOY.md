# Deploying Fikey to a VPS

Runbook for putting the full demo stack — two Fiber testnet nodes, the relay,
the Speed Duel matchmaking server, the built game + keychain — on one small
Linux VPS behind Caddy with real TLS. A $4 box (512 MB–1 GB RAM) is enough;
`setup-vps.sh` adds a 2 GB swap file for headroom.

## What runs where

```
browser ── https://<host>/            Speed Duel (static, served by relay)
           https://<host>/wallet      keychain (static, served by relay)
           https://<host>/rpc*        RPC whitelist proxy ─▶ fnn nodes
           https://<host>/api/*       faucet / health
           wss://<host>/duel          matchmaking ─▶ fikey-duel :8791
                    │
                  Caddy (TLS, :443)
                    ├── /duel  ─▶ fikey-duel        (node, :8791, localhost)
                    └── else   ─▶ fikey-relay       (node, :8790, localhost)
                                     ├─▶ fnn-payer    (:8227 RPC, :8228 P2P)
                                     └─▶ fnn-receiver (:8237 RPC, :8238 P2P)
```

Only 80/443 (Caddy) and 8228/8238 (Fiber P2P) are public. Both fnn RPCs bind
to localhost; the relay's method whitelist is the only way in.

## Prerequisites

- A VPS running Ubuntu 22.04/24.04 or Debian 12, with root SSH access.
- A hostname for TLS: either a domain you point at the VPS, or — with no DNS
  setup at all — `<your-ip>.sslip.io` (e.g. `203.0.113.7.sslip.io`), which
  resolves to the IP automatically and works with Let's Encrypt.
- Locally: Git Bash (ssh/scp/tar), pnpm via corepack.

## Deploy

```sh
# 1. from the repo root on the dev machine: build + upload everything
bash deploy/deploy.sh root@<vps-ip>

# 2. one-time bootstrap on the VPS (packages, fnn binary, systemd, Caddy, ufw)
ssh root@<vps-ip> 'bash /opt/fikey/deploy/setup-vps.sh <your-ip>.sslip.io'

# 3. faucet key (enables /api/provision-vault + /api/topup; testnet only!)
#    devkey.txt is the funded operator key (~1.1M testnet CKB as of 2026-07);
#    testnet-demo-key.txt holds 0.
scp D:/projects/ckb-bin/work/devkey.txt root@<vps-ip>:/opt/fikey/faucet.key
ssh root@<vps-ip> 'chown fikey:fikey /opt/fikey/faucet.key && chmod 600 /opt/fikey/faucet.key \
  && sed -i "s|^#FAUCET_KEY_FILE|FAUCET_KEY_FILE|" /opt/fikey/env/relay.env \
  && systemctl restart fikey-relay'

# 4. peer the two Fiber nodes with each other
ssh root@<vps-ip> 'bash /opt/fikey/deploy/peer-nodes.sh'

# 5. smoke test
curl -s https://<host>/api/health          # {"ok":true,"faucet":true,...}
# then open https://<host> and click "Connect wallet"
```

Re-running `deploy/deploy.sh` after code changes rebuilds, re-uploads, and
restarts the relay + duel services. Node state under `/opt/fikey/fnn-*` is
untouched by deploys.

## Node keys: fresh vs migrated

On first start each fnn generates a node identity (`fiber/sk`) and a CKB key
(`ckb/key`, encrypted with `FIBER_SECRET_KEY_PASSWORD` from
`/opt/fikey/env/fnn.env` — setup generates a random one).

**Fresh keys (default).** The new node CKB keys hold no funds. Nodes pay
commitment/settlement fees from their own key, so top both up (~1000 CKB
each is plenty) before opening channels:

```sh
# on the VPS: print each node's CKB address + balance
cp /opt/fikey/deploy/node-addresses.mjs /opt/fikey/relay/
node /opt/fikey/relay/node-addresses.mjs
# fund from the public faucet https://faucet.nervos.org, or from the operator
# key via the relay's own topup endpoint once the faucet key is installed:
curl -s -X POST https://<host>/api/topup -H 'content-type: application/json' \
  -d '{"address":"<node-ckt-address>","amountCkb":600}'
```

**Migrating the funded local node keys instead** (from the Windows dev
machine's proven setup): stop the services, copy each node's two key files,
set the password you used locally, restart.

```sh
ssh root@<vps-ip> 'systemctl stop fnn-payer fnn-receiver && mkdir -p /opt/fikey/fnn-payer/{fiber,ckb} /opt/fikey/fnn-receiver/{fiber,ckb}'
scp D:/projects/ckb-bin/work/fnn-testnet/fiber/sk  root@<vps-ip>:/opt/fikey/fnn-payer/fiber/sk
scp D:/projects/ckb-bin/work/fnn-testnet/ckb/key   root@<vps-ip>:/opt/fikey/fnn-payer/ckb/key
scp D:/projects/ckb-bin/work/fnn-abandon/fiber/sk  root@<vps-ip>:/opt/fikey/fnn-receiver/fiber/sk
scp D:/projects/ckb-bin/work/fnn-abandon/ckb/key   root@<vps-ip>:/opt/fikey/fnn-receiver/ckb/key
ssh root@<vps-ip> 'chown -R fikey:fikey /opt/fikey/fnn-payer /opt/fikey/fnn-receiver'
# edit FIBER_SECRET_KEY_PASSWORD in /opt/fikey/env/fnn.env to the local one, then
ssh root@<vps-ip> 'systemctl start fnn-payer fnn-receiver'
```

Migrate **keys only** — leave `fiber/store` behind. The local stores contain
stale experimental channels, and the VPS runs a newer fnn than the local
build anyway.

## fnn version note

The VPS runs the official `v0.9.0-rc7` Linux release (override with
`FNN_VERSION=... setup-vps.sh ...`). Local dev runs `v0.9.0-rc4` built from
source with one local patch (force-shutdown of a channel stuck in
`AwaitingChannelReady` — a recovery convenience; see the diff in
`D:\projects\fiber`). rc5–rc7 are small fixes and the demo doesn't depend on
the patch: stuck opens are recovered via the receiver-side `abandon_channel`
path that the relay already whitelists. If rc7 ever misbehaves against this
stack, build the patched binary for Linux (needs a WSL distro or Docker;
Rust + RocksDB won't compile on a small VPS) and drop it at
`/opt/fikey/bin/fnn`.

## Serving Arcade (Quick Draw) instead of Speed Duel

The relay serves whatever `APP_DIST` points at. Upload `apps/arcade/dist`
(add a `cp -r apps/arcade/dist/. "$STAGE/arcade/"` line to `deploy.sh` or scp
it manually to `/opt/fikey/arcade`), set `APP_DIST=/opt/fikey/arcade` in
`/opt/fikey/env/relay.env`, and `systemctl restart fikey-relay`. Arcade
doesn't use `/duel`, so nothing else changes.

## Troubleshooting

- **Logs:** `journalctl -u fnn-payer -f` (same for `fnn-receiver`,
  `fikey-relay`, `fikey-duel`); `journalctl -u caddy -f` for TLS issues.
- **TLS fails:** the hostname must resolve to the VPS and ports 80+443 must
  be reachable (some providers ship an external firewall on top of ufw).
- **`/api/health` says `"faucet":false`:** `FAUCET_KEY_FILE` unset or
  unreadable — see step 3.
- **Wallet iframe blank:** hard-refresh; check `https://<host>/wallet`
  serves HTML and its assets load from `/wallet/assets/...`.
- **Channel open sticks in funding:** same recovery as local dev — abandon
  from the wallet (the relay whitelists `abandon_channel` on both nodes; see
  `docs/RESEARCH.md` operational learnings).
- **OOM on a 512 MB box:** confirm swap is active (`swapon --show`); it is
  created by `setup-vps.sh`.
