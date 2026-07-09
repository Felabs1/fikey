# Research log

Running log of open questions to resolve as Fikey is built out, mostly by
testing against live Fiber testnet nodes and reading current source/docs for
ckb-auth and fnn (Fiber Network Node). Add a dated entry when a question is
resolved instead of deleting it, so the reasoning stays visible.

## Open questions

- [ ] **`open_channel_with_external_funding` + custom lock script.
      `(Phase 2 — standard-lock half CONFIRMED 2026-07-09; custom-lock half
      INCONCLUSIVE/deferred 2026-07-09, proceeding to Phase 3 regardless)`**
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
- [ ] **`shutdown_channel` RPC shape + settlement confirmation.** What does
      `closeSession` need to poll to know the on-chain settlement transaction
      actually confirmed, versus the channel just being marked "closing"?
- [ ] **On-chain "current time" source for session expiry.** The vault
      script's session path reads a timestamp from a header dep
      (`load_header_by_index(0, Source::HeaderDep)`) and compares it to
      `expiry_ms`. This works as a first pass but the _recency_ of that header
      dep isn't validated — a signer could reference an old header with an
      earlier timestamp to make an expired session look unexpired. Needs
      hardening: either require the header dep to be within N blocks of the
      transaction's declared `since`, or redesign around an absolute-timestamp
      `since` requirement on the input itself instead of a header dep. Flagged
      inline in `packages/vault-script/src/entry.rs`.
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
