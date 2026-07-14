#!/usr/bin/env bash
# Build the Fikey stack locally and push it to the VPS. Run from the repo
# root on the dev machine (Git Bash on Windows works):
#
#   bash deploy/deploy.sh root@<vps-ip>
#
# First time on a fresh VPS, follow with the one-time bootstrap:
#
#   ssh root@<vps-ip> 'bash /opt/fikey/deploy/setup-vps.sh <your-ip>.sslip.io'
#
# Subsequent runs just re-upload builds and restart the two app services.
set -euo pipefail

TARGET="${1:?usage: deploy.sh <ssh-target, e.g. root@203.0.113.7>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PNPM="pnpm"
command -v pnpm >/dev/null 2>&1 || PNPM="corepack pnpm"

echo "== building =="
$PNPM -r build
$PNPM --filter speed-duel build:server

echo "== packing =="
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE"/{app,wallet,relay,duel}
cp -r apps/speed-duel/dist/. "$STAGE/app/"
cp -r apps/wallet/dist/. "$STAGE/wallet/"
cp apps/relay/dist/server.js "$STAGE/relay/server.js"
cp -r apps/speed-duel/server/dist/. "$STAGE/duel/"
cp -r deploy "$STAGE/deploy"
tar czf "$STAGE/bundle.tgz" -C "$STAGE" app wallet relay duel deploy

echo "== uploading to $TARGET =="
ssh "$TARGET" 'mkdir -p /opt/fikey'
scp "$STAGE/bundle.tgz" "$TARGET:/tmp/fikey-bundle.tgz"
ssh "$TARGET" '
  set -e
  tar xzf /tmp/fikey-bundle.tgz -C /opt/fikey
  rm /tmp/fikey-bundle.tgz
  id -u fikey >/dev/null 2>&1 && chown -R fikey:fikey /opt/fikey || true
  # Restart app services if this VPS has been bootstrapped already.
  systemctl restart fikey-relay fikey-duel 2>/dev/null \
    && echo "services restarted" \
    || echo "services not installed yet - run: bash /opt/fikey/deploy/setup-vps.sh <hostname>"
'
echo "== done =="
