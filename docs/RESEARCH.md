# Research log

Running log of open questions to resolve as Fikey is built out, mostly by
testing against live Fiber testnet nodes and reading current source/docs for
ckb-auth and fnn (Fiber Network Node). Add a dated entry when a question is
resolved instead of deleting it, so the reasoning stays visible.

## Open questions

- [ ] **ckb-auth version pinning.** Which released version (or commit) of
  `ckb-auth` is compatible with the `ckb-std` version pinned in
  `packages/vault-script/Cargo.toml`? Need to confirm the exact function
  signature / `CkbAuthType` shape before `verify_auth` in `src/auth.rs` can
  be implemented for real.
- [ ] **Recoverable signature / message hash domain.** Confirm exactly what
  message bytes ckb-auth expects to be signed for a secp256k1 recoverable
  signature (raw tx hash? some domain-separated hash?) so `entry.rs` hashes
  the right thing before calling `verify_auth`.
- [ ] **`open_channel_with_external_funding` + custom lock script.** Does
  Fiber's `open_channel_with_external_funding` RPC accept a funding output
  that uses our custom vault lock script, or does it assume a standard
  lock (e.g. secp256k1-blake160)? Untested against a live node.
- [ ] **`send_payment` / `get_payment` RPC shapes.** `packages/queue/src/rpc.ts`
  has placeholder request/response shapes for both — need to confirm field
  names and terminal-status values (`Success`/`Failed`/others) against a
  running fnn node's actual JSON-RPC responses.
- [ ] **`shutdown_channel` RPC shape + settlement confirmation.** What does
  `closeSession` need to poll to know the on-chain settlement transaction
  actually confirmed, versus the channel just being marked "closing"?
- [ ] **On-chain "current time" source for session expiry.** The vault
  script's session path reads a timestamp from a header dep
  (`load_header_by_index(0, Source::HeaderDep)`) and compares it to
  `expiry_ms`. This works as a first pass but the *recency* of that header
  dep isn't validated — a signer could reference an old header with an
  earlier timestamp to make an expired session look unexpired. Needs
  hardening: either require the header dep to be within N blocks of the
  transaction's declared `since`, or redesign around an absolute-timestamp
  `since` requirement on the input itself instead of a header dep. Flagged
  inline in `packages/vault-script/src/entry.rs`.
- [ ] **Invoice amount parsing for budget checks.** `session.ts`'s `pay()`
  needs the invoice's amount to check it against remaining session budget
  before delegating to the queue — currently a placeholder. Need to confirm
  how to decode a Fiber/CKB invoice string (BOLT11-style?) to pull out the
  amount without a full payment attempt.
- [x] **CORS calling the Fiber node RPC from the browser (2026-07-05).**
  Calling `http://127.0.0.1:8227` directly from `apps/demo` (browser JS) fails
  the CORS preflight — the node doesn't return `Access-Control-Allow-Origin`
  and likely doesn't handle `OPTIONS` at all (404 on preflight). Worked
  around for local dev via a Vite proxy (`apps/demo/vite.config.ts`, `/rpc`
  path) so the browser's request is same-origin to the Vite dev server,
  which forwards it server-side. **Still open:** this is a dev-only
  workaround, not a production answer — in a real deployment the browser
  probably shouldn't call the node's RPC directly anyway (session-key
  material and payment orchestration likely belong in a backend relay, not
  fully client-side). Revisit once that backend piece is designed.
