#!/usr/bin/env bash
# One-time VPS bootstrap for the Fikey demo stack.
#
# Run as root on a fresh Ubuntu 22.04/24.04 (or Debian 12) box AFTER
# deploy.sh has uploaded /opt/fikey:
#
#   bash /opt/fikey/deploy/setup-vps.sh <public-hostname>
#
# e.g.  bash /opt/fikey/deploy/setup-vps.sh 203.0.113.7.sslip.io
#       (sslip.io resolves <anything>.<ip>.sslip.io to <ip> - free TLS-able
#        hostname when you don't own a domain)
#
# Safe to re-run; every step is a no-op when already done.
set -euo pipefail

DOMAIN="${1:?usage: setup-vps.sh <public-hostname, e.g. <your-ip>.sslip.io>}"
FNN_VERSION="${FNN_VERSION:-v0.9.0-rc7}"
BASE=/opt/fikey

[[ -d "$BASE/deploy" ]] || { echo "run deploy.sh first - $BASE/deploy missing" >&2; exit 1; }

# --- swap: a $4 box (512MB-1GB RAM) needs headroom for 2x fnn + 2x node ---
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# --- packages ---
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y curl jq ufw openssl gnupg

# Node.js 22 (nodesource) for the relay + duel server
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# Caddy (official repo) for TLS + routing
if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

# --- fnn (Fiber node) release binary ---
mkdir -p "$BASE/bin"
if [[ ! -x "$BASE/bin/fnn" ]]; then
  curl -fL -o /tmp/fnn.tgz \
    "https://github.com/nervosnetwork/fiber/releases/download/${FNN_VERSION}/fnn_${FNN_VERSION}-x86_64-linux-portable.tar.gz"
  rm -rf /tmp/fnn-extract && mkdir /tmp/fnn-extract
  tar xzf /tmp/fnn.tgz -C /tmp/fnn-extract
  install -m 755 "$(find /tmp/fnn-extract -name fnn -type f | head -1)" "$BASE/bin/fnn"
fi

# --- user + layout ---
id -u fikey >/dev/null 2>&1 || useradd --system --home "$BASE" --shell /usr/sbin/nologin fikey
mkdir -p "$BASE"/{env,fnn-payer,fnn-receiver,relay,duel,app,wallet}

cp "$BASE/deploy/fnn/payer-config.yml" "$BASE/fnn-payer/config.yml"
cp "$BASE/deploy/fnn/receiver-config.yml" "$BASE/fnn-receiver/config.yml"
cp -n "$BASE/deploy/env/relay.env" "$BASE/env/relay.env" || true
cp -n "$BASE/deploy/env/duel.env" "$BASE/env/duel.env" || true

# fnn does NOT generate its CKB wallet key - it expects a hex private key at
# <base>/ckb/key and encrypts it in place on first start. Provision fresh
# ones when absent (fund the derived addresses afterwards - see DEPLOY.md).
for n in fnn-payer fnn-receiver; do
  if [[ ! -f "$BASE/$n/ckb/key" ]]; then
    mkdir -p "$BASE/$n/ckb"
    openssl rand -hex 32 > "$BASE/$n/ckb/key"
    chmod 600 "$BASE/$n/ckb/key"
  fi
done

# fnn encrypts each node's CKB key with this password on first start. If you
# migrate existing node keys instead, put THEIR password here before starting.
if [[ ! -f "$BASE/env/fnn.env" ]]; then
  {
    echo "FIBER_SECRET_KEY_PASSWORD=$(openssl rand -hex 16)"
    echo "RUST_LOG=info"
  } > "$BASE/env/fnn.env"
  chmod 600 "$BASE/env/fnn.env"
fi

# --- runtime deps for relay + duel (their dists import bare specifiers) ---
cp "$BASE/deploy/relay.package.json" "$BASE/relay/package.json"
cp "$BASE/deploy/duel.package.json" "$BASE/duel/package.json"
(cd "$BASE/relay" && npm install --omit=dev --no-audit --no-fund)
(cd "$BASE/duel" && npm install --omit=dev --no-audit --no-fund)

chown -R fikey:fikey "$BASE"

# --- systemd ---
cp "$BASE"/deploy/systemd/*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now fnn-payer fnn-receiver fikey-relay fikey-duel

# --- caddy ---
sed "s/^FIKEY_DOMAIN/$DOMAIN/" "$BASE/deploy/Caddyfile" > /etc/caddy/Caddyfile
systemctl enable caddy
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# --- firewall: ssh, http(s), and the two Fiber P2P ports ---
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 8228/tcp
ufw allow 8238/tcp
ufw --force enable

echo
echo "done. site: https://$DOMAIN"
echo "next steps:"
echo "  1. (faucet) upload a funded testnet key to $BASE/faucet.key,"
echo "     chown fikey:fikey + chmod 600 it, uncomment FAUCET_KEY_FILE in"
echo "     $BASE/env/relay.env, then: systemctl restart fikey-relay"
echo "  2. peer the two Fiber nodes: bash $BASE/deploy/peer-nodes.sh"
echo "  3. check: curl -s https://$DOMAIN/api/health"
