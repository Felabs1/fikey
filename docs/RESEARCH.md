# Research log

Running log of open questions to resolve as Fikey is built out, mostly by
testing against live Fiber testnet nodes and reading current source/docs for
ckb-auth and fnn (Fiber Network Node). Add a dated entry when a question is
resolved instead of deleting it, so the reasoning stays visible.

## Open questions

- [x] **`open_channel_with_external_funding` + custom lock script.
      `(Phase 2 — standard-lock half CONFIRMED 2026-07-09; custom-lock half
      CONFIRMED 2026-07-10 via the vault itself in Phase 4)`**

      **RESOLVED (2026-07-10): custom locks work.** The question was finally
      answered not with `always_success` but with the real thing: the vault
      lock script itself (custom code_hash, `data2`, 78-byte args, spawn-based
      ckb-auth verification) successfully funded a channel end-to-end via
      `open_channel_with_external_funding` +
      `funding_lock_script_cell_deps` + `submit_signed_funding_tx`, reaching
      `ChannelReady` on both nodes with the funding tx confirmed on-chain
      (channel `0x754bfc4c...`, funding outpoint `0x86bf41ed...:0`). Fiber
      treats the funding lock as fully opaque — every failure along the way
      was our own script's or client's bug, never a Fiber-side rejection of
      the custom lock. See "Vault as external funding lock — live integration
      findings (Phase 4)" below for the five bugs found and fixed getting
      there. (The earlier `always_success` attempt below remains inconclusive
      as written — it was infra-blocked, and is now moot.)
      Does Fiber's
      `open_channel_with_external_funding` RPC accept a funding output that uses
      our custom vault lock script, or does it assume a standard lock (e.g.
      secp256k1-blake160)? This is the one genuine unknown in the design —
      Phases 3–4 (real vault script, deploy, and the live create/close flow)
      all assume the vault can be the funding lock, so it must be resolved
      first. See `docs/EXECUTION_PLAN.md` Phase 2.

      **Standard-lock half confirmed live (2026-07-09):** opened a real channel
      between node1 and node2 on CKB testnet, externally funded by a plain
      standard secp256k1 lock independent of both channel parties (freshly
      generated key, funded with 600 CKB transferred from node2's own
      wallet) — full `open_channel_with_external_funding` →
      (custom sign, see below) → `submit_signed_funding_tx` → poll
      `list_channels` flow, reaching `ChannelReady` after ~93s of
      `AwaitingChannelReady` (`channel_id
      0xef9508dde817be28964c09cf1e4949bf548e0eaddbe8d2e300cd74f1b34c9bb8`,
      `funding_tx_hash
      0xaa62d0c731c51bb4aa002f07da291831a6d0d1c25f2091f8d6826300157ca4ba`).
      Key sub-findings from this pass:
        - The dev-only `sign_external_funding_tx` RPC (used by the project's
          own `tests/bruno/e2e/external-funding-open` reference test) is
          **not available** on this release build (`Method not found`), so
          signing was done independently using `@ckb-ccc/core`
          (`SignerCkbPrivateKey` + `JsonRpcTransformers.transactionTo/From`)
          implementing the same standard CKB `secp256k1_blake160_sighash_all`
          scheme, reverse-engineered from the dev RPC's own implementation
          (`fiber-lib/src/rpc/dev.rs::sign_external_funding_tx`, using
          `ckb_sdk::unlock::generate_message` with a 65-byte zeroed lock
          placeholder per script group) — confirms this is standard CKB
          signing, not Fiber-proprietary.
        - **Important protocol constraint discovered:** fnn rejects a
          peer-added funding input whose lock matches the *designated*
          `funding_lock_script` when that peer is also the channel
          counterparty using its own default identity lock
          (`FundingError::PeerInputUsesOurFundingLock`, in
          `fiber-lib/src/ckb/funding/funding_tx.rs:997`, checked against
          `context.funding_source_lock_script`). In other words: the external
          funder cannot be the same node as the channel peer funding via its
          own default lock — it must be a genuinely independent lock/key. This
          isn't a blocker for Fikey (the vault is always a third, independent
          script, never either channel party's own identity lock), but it's
          why the first attempt (funder = node2's own identity, node2 also as
          channel peer) failed and had to be redone with an independent key.
        - Node key material layout confirmed on disk: `<node-dir>/ckb/key` is
          a binary keystore, while `<node-dir>/ckb/exported-key` is a plain
          128-hex-char file whose **first 64 hex chars (32 bytes)** are the
          raw secp256k1 private key backing that node's own
          `default_funding_lock_script` (verified by deriving the
          corresponding address via `@ckb-ccc/core` and matching `node_info`'s
          reported `args`); the remaining 64 hex chars appear to be an HD
          chain code, unused for this purpose. Separate from
          `<node-dir>/fiber/sk`, which is the raw Fiber P2P identity key, not
          used for on-chain signing.

      **Custom-lock half: attempted 2026-07-09, INCONCLUSIVE (infra-blocked,
      not rejected by Fiber) — decision made to proceed to Phase 3 without
      full resolution.** `OpenChannelWithExternalFundingParams` in
      `fiber-json-types/src/channel.rs` types `funding_lock_script` as a
      generic `Script` (not restricted to a known code_hash) and its own field
      comment on `funding_lock_script_cell_deps` says it's "useful for custom
      wallet lock scripts whose deps are not part of the genesis defaults" —
      suggestive API-design evidence that custom locks are meant to be
      supported. Live-testing this required real setup, not just an RPC call:

        - Deployed a genuine non-standard lock (`always_success` — unconditional
          unlock, no signature check, distinct code_hash from the standard
          secp256k1 lock) to CKB testnet from
          `/Users/felabs/Documents/fiber/tests/deploy/contracts/always_success`
          (512-byte RISC-V ELF, already vendored in the fiber repo's own test
          fixtures). Deploy tx:
          `0xa0176fa8e0278ad9b19985685aa9db4aace966fced68106e52ed15d03880d635`,
          `code_hash 0xd483925160e4232b2cb29f012e8380b7b612d71cf4e79991476b6bcf610735f6`
          (hash_type `data1`).
        - **Finding: `always_success` with empty `args` is a heavily-shared,
          extremely popular script across CKB testnet** — a `get_cells` search
          for `{code_hash: <ours>, hash_type: data1, args: 0x}` returned dozens
          of KB of results from unrelated third parties (everyone who deploys
          byte-identical `always_success` gets the same code_hash, and empty
          args is the obvious default). Any custom-lock test/design on a shared
          testnet should use unique, non-empty `args` to keep the lock
          distinguishable — `always_success` ignores args entirely for
          unlocking, so this doesn't affect its behavior, only its
          discoverability. Created a second funding cell with random 20-byte
          args to isolate this from later attempts.
        - With a real, on-chain, discoverable funding cell in place (300 CKB,
          unique args) and `funding_lock_script_cell_deps` pointing at the
          deployment's out_point (`dep_type: code`), every
          `open_channel_with_external_funding` call failed at the
          "build unsigned funding tx" step with CKB-RPC-layer errors: `error
          decoding response body`, `TimedOut`, `error sending request`
          (`fiber-lib/src/fiber/network.rs:1850` /
          `fiber-lib/src/rpc/channel.rs:603`). Reproduced 5+ times, including
          after fixing an unrelated funding_amount arithmetic bug (hardcoded
          `0x45d964b800` = 3000 CKB instead of the intended 300 CKB — a real
          mistake on my part, since fixed, but not the cause of the later
          failures), after the args-uniqueness fix, after a 60s cooldown, and
          **after a full restart of node1** (which did not help — failed on
          the very first attempt post-restart, ruling out a stale/degraded
          connection pool as the sole cause).
        - node1's own logs showed the *same* CKB-RPC symptoms hitting
          completely unrelated background jobs at the same time — watchtower's
          periodic checks (`Failed to get transactions: http error: error
          sending request...`) and shutdown-tx checks for *both* pre-existing
          channels — which never touch our custom lock or its cell deps at
          all. This strongly suggests a shared public CKB RPC gateway
          (`ckb.rpc_url: https://testnet.ckbapp.dev/` in the node's
          `config.yml`) reliability issue coincident with testing, not a
          Fiber-side rejection of custom locks. A direct `curl` to the same
          endpoint from the same machine succeeded instantly both before and
          after the failures, and a basic 2-item JSON-RPC batch request also
          worked fine, so the exact failure mechanism (larger batches?
          `get_live_cell` with `with_data: true` specifically?) was not
          pinned down before the decision to stop debugging and proceed to
          Phase 3.
        - **Decision (2026-07-09):** proceed to Phase 3 on the strength of the
          standard-lock confirmation above — that's the load-bearing mechanism
          Phases 3–4 depend on. The custom-lock question remains genuinely
          open (not answered either way) and is not currently blocking;
          revisit later if time permits, ideally against a self-hosted CKB
          node (e.g. `http://127.0.0.1:8114`, matching the project's own
          `tests/bruno` dev/test convention) rather than the shared public
          gateway, to rule out the gateway as the variable.
- [x] **ckb-auth version pinning + message hash domain (2026-07-09, resolved
      together — implemented in `packages/vault-script/src/auth.rs`).** The
      real Rust bindings crate is `ckb-auth-rs`, living inside the
      `nervosnetwork/ckb-auth` monorepo (not published to crates.io, no
      tagged releases as of this date) — pinned via git dependency at commit
      `7c207fb68feeb299ad6eb441551a2ecfe020f180`. It requires
      `ckb-std = "1.1"` (bumped from the scaffold's placeholder `"0.16"`) for
      `spawn_cell`/`exec_cell`. Confirmed call shape: `ckb_auth(entry:
      &CkbEntryType, id: &CkbAuthType, signature: &[u8], message: &[u8; 32])`,
      where `CkbAuthType { algorithm_id, pubkey_hash: [u8; 20] }` maps
      directly onto the vault's existing `owner_auth`/`session_auth` byte
      layout (`args.rs`'s 21-byte `[algo_id, pubkey_hash]`) with no args
      layout changes needed. `CkbEntryType { code_hash, hash_type,
      entry_category }` describes *where* the ckb-auth binary is deployed;
      used `EntryCategoryType::Spawn` (structured parent/child, not the
      older tail-call `Exec`) and hardcoded `code_hash =
      0x24cbc0576afd0bb1e73871363d4724d5a09f428c16090a0f2cb71de6a4221372`
      (`hash_type: data1`) — the actual ckb-auth binary already deployed on
      this testnet, fetched live via `get_live_cell` on tx_hash
      `0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7`
      index 0, the same cell fnn's own `FundingLock`/`CommitmentLock`
      reference as a cell dep in `config.yml`. Any transaction spending the
      vault will need that same cell dep (`dep_type: code`) — a Phase 4
      concern for `createSession`, not enforced by the lock script itself.
      **Message hash domain resolved for free in the same research pass:**
      `ckb_auth_rs::generate_sighash_all()` is ckb-auth's own message-hash
      function, and reading its source confirmed it's the exact standard CKB
      `sighash_all` scheme (blake2b256 with `ckb-default-hash`
      personalization, first-witness-lock-zeroing, length-prefixed
      same-group and trailing witnesses) — byte-for-byte the same algorithm
      already reverse-engineered from `fiber-lib/src/rpc/dev.rs`'s
      `sign_external_funding_tx` during the Phase 2 funding-tx-signing work.
      Both "unconfirmed" items in the original scaffold turned out to be the
      same underlying mechanism. `entry.rs`'s old `load_tx_hash()`
      placeholder-message code was removed entirely; message computation now
      lives inside `auth.rs`'s real (`target_arch = "riscv64"`) arm, since
      it's an implementation detail of calling ckb-auth, not something
      `entry.rs` needs to know about. A `#[cfg(not(target_arch =
      "riscv64"))]` fail-closed stub arm remains for host-mode
      `cargo check --features library` builds only (`ckb_auth_rs`'s real
      functions are themselves riscv64-gated); it is never exercised for
      real — integration tests run the compiled RISC-V binary through
      ckb-testtool's CKB-VM. Verified: `cargo check --features library` and
      `cargo test --no-default-features --features library --test
      vault_tests` both compile clean; the 4 tests still fail on their
      existing `panic!("TODO: enable...")` bodies, as expected (enabling
      them is a separate, later checklist item). See
      `docs/EXECUTION_PLAN.md` Phase 3, item 1.
- [x] **`send_payment` / `get_payment` RPC shapes (2026-07-08, implemented +
      wire-confirmed).** Real shapes pulled from fnn source
      (`fiber-json-types::payment` / `fiber-lib::rpc::payment` in
      `/Users/felabs/Documents/fiber`) and implemented in
      `packages/queue/src/rpc.ts` + `packages/queue/src/types.ts` (Phase 1,
      item 1 — done). Both `send_payment` and `get_payment` return the same
      `GetPaymentCommandResult` shape: `payment_hash`, `status`, `created_at`,
      `last_updated_at`, `failed_error`, `fee`. `status` is a 4-value enum
      (`Created -> Inflight -> Success | Failed`), not the 3-value guess in the
      original stub. Directly confirmed against node1 (`:8227`)/node2 (`:8237`)
      via curl round-trip: `send_payment` returned `status: "Created"`;
      `get_payment` on the same `payment_hash` returned `status: "Success"`,
      field names matching exactly. ACK-aware polling verified end to end:
      payments settle in ~125ms each when sent one-at-a-time, and before/after
      channel-balance deltas matched the sent amounts exactly (balance is the
      terminal-status ground truth — see the `HoldTlcTimeout` note below).
- [x] **`shutdown_channel` RPC shape + settlement confirmation (2026-07-10,
      implemented + wire-confirmed).** Shape (from
      `fiber-json-types/src/channel.rs::ShutdownChannelParams`, confirmed
      live): `{ channel_id, close_script?, fee_rate?, force? }`, returns
      null. `close_script` is where the channel balance settles and — per
      fnn's own field docs — "only support secp256k1_blake160_sighash_all
      script for now"; with `force: false` (default), `close_script` and
      `fee_rate` must both be set. `closeSession()` settles to the OWNER's
      standard secp address, whose args are exactly the owner pubkey hash
      already committed in the vault args (no extra config needed).
      Settlement confirmation: poll `list_channels` with
      `include_closed: true` until the channel's `state_name` is `"Closed"`
      (observed live: `ChannelReady` → `ShuttingDown` → `Closed`, ~2.5 min
      cooperative close); at `Closed` the settlement tx is committed —
      cross-verified on-chain via the indexer (settlement tx spends the
      channel funding outpoint, pays the close_script; channel balance minus
      ~528 shannons close fee at the default 1000 shannons/KW, which is
      sufficient since close-tx witnesses are standard-size — signed by the
      nodes' own funding lock, not the vault). Implemented in
      `packages/session/src/channel-rpc.ts` (`shutdownChannel`,
      `listChannels(includeClosed)`) and `session.ts` (`closeSession`,
      throws on timeout rather than lying). Full-lifecycle verification
      (create → open → close → on-chain settlement to owner) in
      `docs/EXECUTION_PLAN.md` Phase 4, item 2.
- [x] **On-chain "current time" source for session expiry (2026-07-09,
      DECISION: document as known limitation, not fixed).** The vault
      script's session path reads a timestamp from a header dep
      (`load_header_by_index(0, Source::HeaderDep)`) and compares it to
      `expiry_ms`. The recency of that header dep isn't validated — a signer
      could reference an old header with an earlier timestamp to make an
      expired session look unexpired.

      **Researched both mitigations this entry originally floated, and both
      turn out not to actually close the gap:**
        - *"Require the header dep within N blocks of the tx's declared
          `since`"* — doesn't help. `since` (any flavor: absolute block,
          absolute timestamp, or relative) is a **lower bound** enforced by
          consensus ("cannot confirm before X") - it never proves anything
          about how far the *real* current tip has advanced. An attacker
          picks both the header dep *and* the `since` value; anchoring both
          arbitrarily far in the past still satisfies "N blocks apart"
          trivially, since nothing forces N blocks to have *really* elapsed
          since now.
        - *"Redesign around an absolute-timestamp `since` requirement on the
          input instead of a header dep"* — same fundamental issue,
          restated. `since` only gates *confirmation* timing (attacker-side
          lower bound), it can't produce a value a script can trust as
          "current time" any more than a header dep can.
        - Checked the standard CKB **cheque lock**
          (`ckb-sdk-rust::tx_builder::cheque`, `CHEQUE_CELL_SINCE`) as the
          closest real-world analog (its own claim/refund deadline). It
          doesn't solve this problem either — it sidesteps it: the "deadline"
          is implemented as the *sender* gaining a new lower-bound-gated
          reclaim right after a timeout, not as the *receiver's* claim right
          being revoked. That's a materially different security property
          (a new option appearing vs. an existing one being denied) and
          confirms there's no clean native CKB primitive for the latter,
          which is what our session-key revocation needs.
      **Conclusion:** enforcing a hard, tamper-proof "reject after time X"
      check purely from script logic is a structural limitation of CKB's
      script model (no trusted current-time oracle inside the deterministic
      VM), not something fixable with a quick tightening pass. A real fix
      would need an actual trusted timestamp source (e.g. an oracle cell
      updated by a mechanism outside this script's control) - out of scope
      for the hackathon.
      **Why this is an acceptable known limitation, not a critical flaw:**
      `check_cap` (in `entry.rs`) runs independently of `check_not_expired`
      and is fully sound regardless of this gap - even a session key that
      bypasses expiry can never move more than `cap` shannons out of the
      vault to a different lock. The blast radius of a leaked/misused
      session key stays bounded by `cap` either way; this gap only affects
      the *time* dimension of that bound, not the *amount* dimension.
      Documented inline in `packages/vault-script/src/entry.rs` and here for
      the Phase 5 honest writeup.
- [x] **Invoice amount parsing for budget checks (2026-07-09, implemented +
      wire-confirmed).** Resolved via the node's own `parse_invoice` RPC
      (`fiber-lib::rpc::invoice`, params `{ invoice }`, result `{ invoice:
      CkbInvoice }` with `amount: Option<u128>` hex-or-null) — no need to
      reimplement the invoice encoding client-side. Wired into
      `packages/queue/src/rpc.ts` (`parseInvoice`) and
      `packages/session/src/session.ts` (`invoiceCost`, replacing the old
      hardcoded-`0n` placeholder); fails closed (throws) if an invoice has no
      fixed amount. Verified live: a session with `cap = amount - 1` correctly
      rejected `pay()` before any spend (`budget exceeded: cap=999999999
      spent=0 cost=1000000000`); a session with `cap = amount` succeeded and
      `getStatus().remainingBudget` drained to exactly `0n` after the real
      payment settled. See `docs/EXECUTION_PLAN.md` Phase 1, item 2.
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

## Vault as external funding lock — live integration findings (Phase 4)

Getting `createSession()` from "typechecks" to "channel actually reaches
`ChannelReady` funded by the vault" (2026-07-09/10) surfaced five real bugs,
each root-caused from node logs + on-chain script exit codes, plus two
operational learnings. Every failure manifested identically at the surface
(channel holds `AwaitingChannelReady`, then silently disappears from
`list_channels`; vault cell stays live) — the *only* way to tell them apart
was the `TransactionScriptError` exit code in node1/node2's logs when the
funding tx hit the CKB mempool. Recorded here in the order found:

1. **A header dep can never be supplied on the external-funding path — the
   expiry check must tolerate its absence (exit code 9,
   `MissingHeaderDep`).** `submit_signed_funding_tx` verifies the signed tx
   against the unsigned one and rejects ANY change outside witnesses
   (`"Signed funding transaction raw data mismatch; only witnesses may
   change for external funding"` — confirmed live by attempting to append a
   tip header dep client-side before signing). Fiber's own funding-tx
   builder has no idea a custom lock wants a header dep, so `header_deps`
   is always `[]`. Since this flow is (currently) the only way the vault's
   session path is ever exercised, hard-failing on a missing header dep
   made the vault unusable for its core purpose. **Fix:** `entry.rs`
   `check_not_expired` now treats a missing header dep as "can't check,
   don't enforce" — expiry becomes best-effort, cap remains the binding
   constraint (consistent with the already-documented header-dep-recency
   limitation above: the *amount* dimension of the session's blast radius
   is the sound one, the *time* dimension was already advisory).

2. **Cap accounting must be scoped to the vault's own input group, not "all
   foreign-lock outputs" (exit code 12, `CapExceeded`).** Fiber's
   external-funding flow always has the channel peer co-contribute its own
   reserve input (and take its own change back) in the SAME funding tx —
   observed live: 2 inputs / 3 outputs, with node2's ~7,963 CKB change
   counted by the old `check_cap` against a 300 CKB cap. **Fix:** leaving =
   (sum of `Source::GroupInput` capacities) − (sum of outputs back to the
   vault's own lock hash); other parties' cells are invisible to the check.
   This is also just the semantically correct definition of a delegated
   spending allowance.

3. **ckb-auth's sighash zeros the ENTIRE lock field, path flag included
   (exit code 10, `AuthFailed`).** `vault.ts`'s placeholder witness for
   message computation kept `path_flag` as a real non-zero byte and only
   zeroed the 65 signature bytes. `ckb_auth_rs::generate_sighash_all` zeros
   all of `WitnessArgs.lock` (`temp[20..20+lock_length].fill(0)`) before
   hashing. The Rust test harness had this right (`vec![0u8;
   witness_lock_len]`); the TS port diverged. **Fix:** zero all 66 bytes in
   the placeholder; the real witness still carries the real path flag.

4. **noble-curves v2 `sign()` prehashes with sha256 by default (exit code
   10, `AuthFailed` — persisting after fix 3).** `@noble/curves` v2's
   `secp256k1.sign(msg, key)` treats `msg` as an unhashed message and
   signs `sha256(msg)` unless `prehash: false` is passed. Our `message` is
   already the final blake2b-256 sighash that on-chain ckb-auth recovers
   the pubkey over directly, so the recovered pubkey was garbage and
   blake160 comparison failed. Isolated host-side without burning a live
   attempt: sign a fixed 32-byte message as `vault.ts` does, recover over
   the raw message the way ckb-auth does → wrong pubkey; recover over
   `sha256(message)` → correct pubkey; `prehash: false` → correct pubkey
   over the raw message. **Fix:** `secp256k1.sign(message, key, { format:
   "recovered", prehash: false })` in `vault.ts`. Note the TS signing path
   had never actually been validated on-chain before this — every earlier
   live failure (exit 9, exit 12) aborted before `verify_auth` ran, and the
   Phase 3 tests sign with the Rust `secp256k1` crate (which takes a
   digest directly, no prehash concept). The very next live run after this
   fix went straight to `ChannelReady` in ~90s.

5. **A vault that has been spent from before has MULTIPLE cells under the
   same lock, and Fiber's builder will collect several of them into one
   funding tx — the sighash must cover the whole input group (exit code 10,
   `AuthFailed`, found 2026-07-10 during the closeSession lifecycle
   test).** Every funding tx returns the vault's change to the vault's own
   lock, so from the second session onward the vault is a multi-UTXO
   wallet. Observed live: Fiber's funding builder pulled BOTH vault cells
   (a ~150 CKB change cell + the fresh 400 CKB cell) into one tx as inputs
   0 and 1. Same-lock inputs form one script group with ONE signature in
   the group's first witness slot — and `generate_sighash_all` hashes the
   first group witness (lock zeroed) PLUS every remaining group witness
   verbatim (length-prefixed), plus any witnesses beyond the input count.
   `vault.ts` originally assumed a single vault input and hashed only the
   first witness → message mismatch. Root-caused WITHOUT node logs by
   re-calling `open_channel_with_external_funding` and dumping the unsigned
   tx (2 vault inputs visible immediately). **Fix (client-side only, no
   redeploy):** find ALL vault input indices, sign into the first slot,
   and hash the remaining group witness slots exactly as they will be
   submitted (Fiber's own placeholders, left untouched). The next run also
   had two vault inputs and went straight to `ChannelReady`. Bonus
   confirmation: the GroupInput-scoped cap check (fix 2) handled the
   multi-input case correctly by construction (550 CKB in − 300 CKB change
   = 250 CKB leaving, under the 300 CKB cap).

Operational learnings from the same debugging arc:

- **Incomplete open attempts reserve the funding cell on BOTH nodes.** A
  failed/abandoned `open_channel_with_external_funding` leaves the
  designated funding lock's cells reserved (later attempts fail with
  "capacity not enough" even though `get_live_cell` says live).
  `abandon_channel` must be called on the initiating node AND the peer —
  each tracks its own channel state independently, and the peer's
  reservation survives an initiator-side abandon. (Peer-side stuck attempts
  eventually self-clean via "Abort funding on timeout", but that takes
  minutes.)

- **Two stacked funding-amount minimums (2026-07-10, both confirmed live
  during the demo click-through).** (1) `open_channel_with_external_funding`
  rejects a raw funding amount under 12_000_000_000 shannons (120 CKB) with
  an actor-startup panic. (2) The acceptor evaluates its auto-accept
  minimum (`rpc.channel` default config; node2's is 100 CKB) against the
  EFFECTIVE amount = funding − 120 CKB, not the raw amount — observed live:
  funding 130 CKB surfaced on node2 as "CKB funding amount 1000000000 [10
  CKB] is less than required auto-accept minimum", and the channel sat
  "pending manual acceptance" (invisible to the opener beyond a stalled
  RPC) until node1 aborted on its own 5-minute funding timeout. So the
  practical floor for auto-accepted channels against a peer with a 100 CKB
  minimum is 220 CKB; the demo funds 250 (effective 130 — matching the
  `local_balance` the channel then reports).

- **Fiber's funding fee estimate assumes standard-size (65-byte lock)
  witnesses.** The vault's witness lock is 66 bytes (path flag +
  signature), making the built tx fall exactly 1 shannon short of the
  network minimum fee rate (`PoolRejectedTransactionByMinFeeRate`, 842 vs
  843 required — confirmed live). Fixed by passing the optional
  `funding_fee_rate` param (2000 shannons/KW, double the 1000 minimum) in
  `openChannelWithExternalFunding`.

- **Redeploy hygiene:** each vault-script behavior fix means a new
  code_hash (data2 = exact binary hash), a fresh funded vault cell with the
  new code_hash, and updated `funding_lock_script_cell_deps`. Current
  deployment: `code_hash
  0x55b94fe60af6576e0ccf168dfe3721436eb384aefe18a9c23708f00d8148c32c`
  (`data2`), deploy tx
  `0x3ada53ced9686aa4a297dc55b1750b685d312c5c6de455e1ecd6bfa002b57b27:0` —
  full supersession history in `docs/EXECUTION_PLAN.md` Phase 3, item 2.
  Fixes 1–2 are covered by two new Rust integration tests
  (`session_spend_with_no_header_dep_succeeds_under_cap`,
  `session_spend_ignores_unrelated_foreign_output_capacity`); 6/6 pass
  against the deployed binary.

## Fiber node behavior notes

- **`HoldTlcTimeout` does not necessarily mean payment failure.** Observed this
  error logged on the receiver node (`fnn::fiber::settle_tlc_set_command`) for
  every payment in a 3-payment test batch on 2026-07-07, alongside normal
  `Committed` → `RemoveAckConfirmed` commitment transitions on both nodes.
  Channel balance was checked before and after the batch: local_balance
  dropped by exactly 0.3 CKB and remote_balance rose by exactly 0.3 CKB,
  matching 3 × 0.1 CKB payments precisely — confirming all three payments
  actually settled despite the error-level log line. Don't treat this log
  message alone as a failure signal; verify against `channel list_channels`
  balances (the ground truth) before concluding a payment failed. Worth
  narrowing down further: possibly logged as part of normal TLC hold-timer
  teardown after successful settlement, not an actual error condition. Flagged
  as a standalone submittable finding — see `docs/EXECUTION_PLAN.md` Phase 5.

  **Root cause confirmed + poll loop verified safe (2026-07-09).** Traced the
  log line to `fiber-lib/src/fiber/settle_tlc_set_command.rs`: `HoldTlcTimeout`
  is returned by `verify_invoice_status` when a TLC arrives for an invoice
  whose status is already `Paid` (line ~264: `CkbInvoiceStatus::Paid =>
  Err(TlcErrorCode::HoldTlcTimeout)`), and by
  `leave_just_fulfilled_tlcs_for_non_mpp_invoice` when rejecting *overpaid/duplicate*
  TLCs after the fulfilling one is already accepted — i.e. it's the receiver
  rejecting redundant TLCs for an already-settled invoice, not a real failure.
  Separately confirmed the payer-side `PaymentStatus` state machine
  (`fiber-types/src/payment.rs::calc_payment_status`) has an explicit
  `is_final()` guard (a final status is returned as-is, never recalculated),
  and `Failed` is only reached when *all* attempts have failed *and* no more
  retries are allowed — so `get_payment`'s `status` field is genuinely
  terminal and structurally unrelated to this receiver-side log line.
  `packages/queue/src/queue.ts`'s poll loop only ever reads `get_payment`'s
  `status` field (never logs), so it was already immune to this by
  construction — verified live by firing 3 payments through the real
  `PaymentQueue.enqueue()` back-to-back (`Promise.all`, no waiting between
  calls): all 3 resolved `status: "Success"`, and `channel list_channels`
  balance deltas matched exactly (`local_balance` −0xBB8 / `remote_balance`
  +0xBB8 = 3000 shannons = 3 × 1000-shannon payments). See
  `docs/EXECUTION_PLAN.md` Phase 1, item 3 (done, no code change needed).

- **Back-to-back payments collide; serialization is load-bearing (2026-07-08).**
  Sending payments on a single channel back-to-back without waiting for each to
  reach a terminal status causes TLC collisions and can force-close the channel.
  This is exactly why `packages/queue`'s serialized promise chain exists — it's
  not an optimization, it's required for correctness. Payments must be sent
  one-at-a-time with ACK-aware polling (see the resolved `send_payment` /
  `get_payment` entry above).

- **Invoices are single-use; payer ≠ receiver (2026-07-08).** The demo's
  create-invoice-per-payment flow works: each payment generates a fresh invoice.
  Invoices are single-use (can't be replayed), and the payer and receiver must
  be different nodes — self-payment (node paying its own invoice) is blocked by
  the node.

- **Two Vite proxy paths needed in dev (2026-07-08).** To exercise both nodes
  from the browser without CORS failures, `apps/demo/vite.config.ts` needs two
  proxy paths: `/rpc` → node1 (payer, `:8227`) and `/rpc-receiver` → node2
  (receiver, `:8237`). The longer prefix (`/rpc-receiver`) must be listed
  **first** in the proxy config, otherwise `/rpc` matches it and receiver calls
  are misrouted to node1. Extends the CORS workaround in the resolved Open
  Questions entry above.

- **Gossip false-positive / `--fiber-sync-network-graph false` workaround
  (details TBD).** Placeholder — a standalone infra finding to be written up in
  full for Phase 5 (see `docs/EXECUTION_PLAN.md`). Specifics of the gossip
  false-positive and the `--fiber-sync-network-graph false` workaround still to
  be captured here.

## vault-script build/toolchain notes

- **Real RISC-V build needs a RISC-V GCC cross-compiler as of `ckb-std 1.1`
  (2026-07-09).** The scaffold's placeholder `ckb-std = "0.16"` had no C
  dependency; bumping to `ckb-std = "1.1"` for ckb-auth-rs compatibility (see
  the resolved "ckb-auth version pinning" entry above) pulled in a C build
  script (`c/dlopen.c`, `c/libc.c`) that `cc-rs` tries to compile via a
  `riscv64-unknown-elf-gcc` binary. That exact name isn't what Homebrew
  provides (`brew install riscv64-elf-gcc` installs `riscv64-elf-gcc`, no
  "unknown" vendor component) — set
  `CC_riscv64imac_unknown_none_elf=riscv64-elf-gcc` as an env var when
  invoking `cargo +nightly build` to point `cc-rs` at the actual binary,
  rather than trying to find/build a differently-named toolchain.
- **`-Z build-std-features=panic_immediate_abort` broke on nightly
  2026-07-08 (`rustc 1.99.0-nightly`) (2026-07-09).** This specific nightly
  snapshot changed `panic_immediate_abort` from a `build-std` feature flag
  into a real, separate panic strategy, erroring with `panic_immediate_abort
  is now a real panic strategy! Enable it with panic = "immediate-abort" in
  Cargo.toml, or with the compiler flags -Zunstable-options
  -Cpanic=immediate-abort`. Rather than chase the new unstable-profile
  syntax, just dropped `-Z build-std-features=panic_immediate_abort`
  entirely from the build command — `[profile.release]` already sets
  `panic = "abort"` in `Cargo.toml`, which is sufficient; the working build
  command is now just:
  ```
  CC_riscv64imac_unknown_none_elf=riscv64-elf-gcc \
    cargo +nightly build --release --target riscv64imac-unknown-none-elf \
    -Z build-std=core,alloc,panic_abort
  ```
  Nightly moves fast — if this breaks again on a newer nightly snapshot,
  check for further build-std/panic-strategy flag churn before assuming a
  regression in our own code.

- **UNRESOLVED: ckb-auth invocation fails with an atomic-instruction error on
  BOTH local sim and live testnet (2026-07-09).** Spending a real
  vault-locked cell that reaches `verify_auth` fails with `VM Internal Error:
  InvalidInstruction { pc: ~90568, instruction: 336246191 }` (opcode
  `0x2f` = RISC-V AMO / "A" atomic extension), inside the ckb-auth binary.
  **Correction to an earlier assumption in this log:** this was first thought
  to be a purely local ckb-script/ckb-vm testing-crate limitation (no
  published `ckb-script` — 0.114.0 / 0.116.1 / 1.1.1 — enables `ISA_A` in its
  `ScriptVersion` → ISA mapping, though `ckb-vm` itself supports atomics). But
  submitting the real spend to the **live CKB testnet node** (`ccc`
  `sendTransaction`, verified by the node's own tx-pool) returns the *same*
  `InvalidInstruction { pc: 90568, instruction: 336246191 }` via
  `TransactionFailedToVerify`. So the live network rejects it too — it is
  **not** verified-working-on-live, contrary to what a draft of the plan doc
  briefly claimed (now corrected there too).
  Tried, all with the identical failing instruction+pc: `Data1`/`Data2`
  `hash_type` on the ckb-auth reference; `Exec`/`Spawn` `entry_category`;
  adding the standard `secp256k1_data` table cell dep
  (`0x8f8c79eb...c9f` index 3, resolved from ccc's `Secp256k1Blake160` dep
  group). The invariance across all of these points to ckb-auth's own code
  reaching this instruction regardless of invocation.
  **ROOT CAUSE FOUND (2026-07-09) — it's OUR binary, not ckb-auth.**
  Disassembling our own compiled vault binary
  (`riscv64-elf-objdump -d`) shows it contains **6 atomic instructions**,
  and the one at `pc 0x161c8` is `lr.d.aq a1,(s5)`, encoding `0x140ab5af` =
  `336246191` — a byte-for-byte match with the failing instruction. So the
  VM is rejecting an atomic (`LR.D`, load-reserved doubleword, RISC-V "A"
  extension) **inside the vault script itself**, on the code path that leads
  into `verify_auth` (the cap/expiry-only tests pass because they never reach
  that code). The CKB VM's `ScriptVersion` does not include `ISA_A`, so any
  atomic instruction in a script is un-runnable — this is why it fails
  identically on local sim and live testnet. The atomics come from the
  `bytes` crate's Arc-style refcounting (`bytes::bytes::release_shared`),
  pulled in transitively via `ckb-std 1.1` → `ckb-types` → `ckb-gen-types` →
  `bytes 1.12`.
  **The fix (Fiber's approach):** Fiber compiles all its scripts with
  `RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs,-a"` (see
  `nervosnetwork/fiber-scripts` `contracts/funding-lock/Makefile`). The
  trailing `-a` **disables the atomic extension**, so LLVM lowers atomics to
  `__atomic_*` libcalls, which `ckb-std`'s `dummy-atomic` feature (on by
  default) satisfies with single-threaded no-op implementations. Our original
  build command omitted this flag entirely — a real gap in the scaffold's
  documented build recipe.
  **My first attempt at applying the fix hit a secondary problem:**
  `-C target-feature=-a` alone makes the build fail with
  `rustc-LLVM ERROR: Cannot select: ... AtomicLoadAdd ... In function:
  bytes::release_shared` — current LLVM (rustc nightly 1.99, stable, and
  1.95.0 all tried) can't lower that specific `fetch_sub(Release)` on i64 to
  a libcall when the atomic *instructions* are removed from the target ISA
  entirely (which is what bare `target-feature=-a` does - it deletes the
  AMO/LR/SC instructions from what the backend can select, and the backend
  has no substitute for this particular atomic RMW op).

  **RESOLVED (2026-07-09) — the correct flag is `-C passes=lower-atomic`,
  not `target-feature=-a`.** The user identified this from a separately
  proven-working build config (a different local project that successfully
  deployed against `ckb-std = "1.1"`). Its Makefile uses:
  ```
  FULL_RUSTFLAGS := -C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic
  ```
  `-C passes=lower-atomic` is an LLVM IR-level pass that rewrites atomic
  operations into non-atomic equivalents *before* instruction selection ever
  runs - a fundamentally different mechanism from `target-feature=-a`
  (which only removes instructions from the target's ISA and relies on the
  backend already knowing how to lower each specific atomic op to a
  libcall). Rebuilt with this exact flag combination:
  ```
  RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic" \
    CC_riscv64imac_unknown_none_elf=riscv64-elf-gcc \
    cargo +nightly build --release --target riscv64imac-unknown-none-elf \
    -Z build-std=core,alloc,panic_abort
  ```
  Confirmed via `objdump -d`: **0 atomic instructions** in the rebuilt binary
  (down from 6). Ran the full local test suite
  (`cargo test --no-default-features --features library --test vault_tests
  -- --include-ignored`): **all 4 tests pass**, including
  `owner_reclaim_succeeds` and `session_spend_under_cap_succeeds`, which
  exercise real ckb-auth signature verification via `spawn` end-to-end. No
  need for Fiber's fallback of dropping `ckb-auth-rs`/downgrading `ckb-std`
  after all - `ckb-std 1.1` + `ckb-auth-rs` (pinned commit `7c207fb6`) works
  fine with the right rustflags. See `packages/vault-script/README.md` for
  the corrected, permanent build command.
  **Redeployed with the fix (2026-07-09):** rebuilt with the corrected
  rustflags (confirmed via `objdump -d`: 0 atomic instructions, down from 6),
  stripped (53360 → 26840 bytes), and deployed to CKB testnet: `code_hash
  0x3feb05c276ddbeac696fa222b61b643386be73bfe4b23e5f8b8e3f3ff0a7fde2`,
  `hash_type: data2`, deploy tx
  `0x248c00cd0263f36c7660a592b10c4e246739f3bd66ae87c553622f169bf40626`, index
  0 - confirmed live via `get_live_cell`. This is the code_hash to use going
  forward; the two earlier deployments (`0x451a692e...` with `data1`, and
  `0x128ca2cd...` with `data2` but pre-fix atomics) are both stale/broken and
  should not be referenced. See `docs/EXECUTION_PLAN.md` Phase 3 item 2 for
  the full deployment history.
  **Resource note:** debugging this burned significant testnet CKB before the
  fix was found — the (broken, pre-fix) vault binary was deployed 2×
  successfully (~29 KB / ~29,000 CKB each; a 3rd deploy attempt failed on
  insufficient funds), and node2's funding wallet dropped from ~100,260 to
  ~28,060 CKB across repeated top-ups of the throwaway funder key. The final,
  correct redeploy above needed one more top-up (+20,000 CKB) — node2's
  wallet now sits at ~8,062 CKB total after all of this session's testnet
  activity (down from ~100,260 CKB at the start of Phase 2). The throwaway
  funder key retains ~4,876 CKB, available for the Phase 4 live create/close
  flow work without needing another top-up from node2.

## Session durability & recovery (added 2026-07-11)

Sessions were pure in-memory state (`packages/session`'s module-level Maps;
the keychain persisted only keys) while the channel a session opens outlives
the page. Any reload/tab-close between `createSession` and `closeSession`
lost the `channel_id` - leaving the channel open on the node with the vault's
funded balance inside and nothing that would ever close it. Bounded by the
cap, but stranded until a human force-closes by hand. This is not
hypothetical: the sibling ckb-controller exploration produced exactly this
failure three times in one afternoon of supervised multi-browser testing
(one dangling funded channel + two force-closed commitment cells), and every
recovery required chain forensics plus node-side access no player has. The
`abandon_channel` learning above (reservations survive on BOTH nodes) was
documented here but never wired into code.

Fix (packages/session `store.ts` + additions to `session.ts`, surfaced
through the SDK and wired into the keychain):

- **Write-through persistence** - every recovery-relevant state change
  (channel id assignment, spent, status) lands in a pluggable `SessionStore`
  the moment it happens. The keychain swaps in a localStorage-backed store at
  its origin (same isolation story as the keys); default stays in-memory.
  The session private key is deliberately never persisted - it signs only
  the funding tx, and a resumed session can pay and close without it (both
  are node RPCs).
- **`resumeSessions()`** - at keychain boot, rebuilds sessions from records,
  reconciling each against `list_channels` (the node is the ground truth,
  same principle as the payment poll loop): ChannelReady → payable again,
  Closed → record dropped, vanished/never-had-an-id → `stale` (new
  `SessionState`), node unreachable → record left untouched for a later
  pass. A reconnecting game's `startSession` now reuses the live channel
  instead of opening (and paying for) a second one.
- **`abandonSession()`** - wires up the never-called `abandon_channel`, on
  the initiator and (via the relay's `/rpc-receiver`, now allowlisted for
  it) the peer, per the both-sides reservation finding above. Fails closed:
  if abandon errors while `list_channels` still shows the channel, the
  record is kept and the error rethrown - a recovery handle is never
  dropped while the node still tracks the channel. Refused for `open`
  sessions (those settle via `closeSession`).
- **`syncSession()`** - status reconciliation against the node, so a
  remotely-closed/force-closed channel is detected instead of `getStatus`
  echoing the stale in-memory copy. The keychain's `disconnect` no longer
  wipes the session (detaching a game does not end the session; ending it
  is `cashOut`'s job).

Covered by `packages/session/test/durability.test.mjs` (9 behavioral tests
against the built package with a scripted fake node behind `global.fetch` -
the real pipeline runs end-to-end, including the vault group sighash +
recoverable signature inside `createSession`): write-through content,
resume-after-reload (payable + closable without the key, `spent` intact),
closed-while-away, stale + abandon (initiator+peer), unreachable-node
no-guessing, the fail-closed abandon branch, open-session abandon refusal,
remote-close detection, and memory-store default. `pnpm --filter
@fikey/session test`.

**Live abandon confirmation (2026-07-11).** The abandon path above was run
against two real testnet fnn nodes (node1 payer `:8227`, node2 receiver
`:8237`, freshly peered; both keys faucet-funded): a genuine stuck open
(`open_channel_with_external_funding` with a funded standard secp lock,
signed funding tx never submitted; both nodes showed `NegotiatingFunding`)
was rebuilt from a persisted record - `resumeSessions()` classified it
`pending` - then `abandonSession(id, { peerNodeUrl })` moved the channel to
`Closed` on BOTH nodes, dropped the record, and a second
`open_channel_with_external_funding` with the SAME funding lock succeeded
immediately after (while reserved it fails "capacity not enough" - see the
operational learnings above). Wire shape source-verified against fnn:
`abandon_channel` lives in the **channel** RPC module (not dev),
`AbandonChannelParams { channel_id }`, and per its own doc "only channels not
in Ready or Closed state can be abandoned" - matching abandonSession's
refusal to abandon an `open` session.

**Live resume confirmation (2026-07-11) - the full recovery loop.** Two
separate OS processes against the same two testnet nodes: process A created a
real vault (tx `0x97b118b3...`, cap 300 CKB), opened a real vault-funded
channel through `createSession` (real session-path group sighash; channel
`0x67c66424...`, ChannelReady in 66s), then **exited without closing** - the
crash simulation; the session private key died with it. Process B, from the
persisted store records alone: `resumeSessions()` brought the session back as
`open`, a real 1 CKB invoice (node2 `new_invoice`, no preimage needed on this
build) was **paid through the recovered channel in 626ms** with `spent`
write-through updating, and `closeSession` settled cooperatively in 42s -
owner's address gained exactly **+249 CKB on-chain** (250 funded − 1 paid),
record dropped. Recovery is live-proven end to end: a reload can no longer
strand a session - live channels come back payable + closable with no keys,
stuck ones are abandonable on both nodes (see the abandon confirmation above).
