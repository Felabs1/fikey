#!/usr/bin/env bash
# Connect the payer Fiber node to the receiver node (idempotent) and print
# both node identities. Run on the VPS after both fnn services are up.
set -euo pipefail

rpc() { # rpc <port> <method> <params-json>
  curl -sf -X POST "http://127.0.0.1:$1" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":[$3]}"
}

echo "== payer (:8227) =="
rpc 8227 node_info '' | jq '{version: .result.version, pubkey: .result.pubkey, peers: .result.peers_count, channels: .result.channel_count}'
echo "== receiver (:8237) =="
recv_info=$(rpc 8237 node_info '')
echo "$recv_info" | jq '{version: .result.version, pubkey: .result.pubkey, peers: .result.peers_count, channels: .result.channel_count}'

# Prefer the loopback multiaddr (both nodes share this machine).
addr=$(echo "$recv_info" | jq -r '[.result.addresses[] | select(startswith("/ip4/127.0.0.1"))][0] // .result.addresses[0] // empty')
if [[ -z "$addr" ]]; then
  echo "receiver announced no addresses yet - wait a few seconds after startup and re-run" >&2
  exit 1
fi

echo "connecting payer -> receiver at $addr"
rpc 8227 connect_peer "{\"address\":\"$addr\",\"save\":true}" || true
sleep 2
echo "== payer peers =="
rpc 8227 list_peers '' | jq '.result'
