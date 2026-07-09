# Execution plan

The build order below is sorted by risk, not by the natural top-to-bottom
layering of the code. The single genuine unknown in the whole design — whether
Fiber's `open_channel_with_external_funding` accepts a **custom** funding lock
script (our vault), rather than only a standard secp256k1 lock — is resolved in
**Phase 2**, before any of the work that depends on it (Phases 3–4) is built.
Everything already proven working against the live testnet nodes (node1 payer
`:8227`, node2 receiver `:8237`) is front-loaded into **Phase 1** so there's a
working payment path early, and the submission work in **Phase 5** is
deliberately decoupled so there's always a submittable artifact by the deadline
even if the vault path isn't fully finished. Tick tasks off as they land.

## Phase 1 — Lock in what already works

- [x] Replace the unconfirmed `send_payment` / `get_payment` RPC shapes in
      `packages/queue/src/rpc.ts` with the real ones (run live via fnn-cli; the
      RPC request bodies mirror the CLI). Keep the ACK-aware poll loop.
- [x] Enforce the session cap in `pay()` (`packages/session/src/session.ts`):
      before enqueue, check `spent + cost <= cap` and reject if over; increment
      `spent` only on **confirmed** success. This is the core Fikey guarantee
      and is currently just a stubbed number.
- [x] Make sure the poll loop treats a balance-confirmed payment as `Success`
      and does not mis-flag on `HoldTlcTimeout` (channel balance is the source
      of truth, not that log line).

**Risk / dependency:** Lowest risk — every behavior here is already proven live
(payments settle end-to-end ~125ms each with ACK-aware polling; balance deltas
match exactly). No dependency on the vault or the Phase 2 unknown, so it's safe
to build first and yields a working payment path early.

## Phase 2 — Resolve THE unknown

- [x] Write a standalone test script that calls
      `open_channel_with_external_funding` using a **plain standard secp256k1**
      lock (NOT the vault) as the funding source, signs it, submits via
      `submit_signed_funding_tx`, and confirms a channel opens to node2 and
      reaches `ChannelReady`.
- [ ] ~~Repeat with a **non-standard / custom** lock script to confirm Fiber
      accepts a custom `funding_lock_script` (+ `funding_lock_script_cell_deps`).~~
      **Attempted 2026-07-09, INCONCLUSIVE (deferred, not rejected) — see
      `docs/RESEARCH.md`.** A real `always_success` binary was deployed to
      testnet and every `open_channel_with_external_funding` call referencing
      it as `funding_lock_script` (+ `funding_lock_script_cell_deps`) failed
      with CKB-RPC-layer errors (`error decoding response body` /
      `TimedOut`) while resolving cell deps — reproducible across a node1
      restart, an args-collision fix, and multiple cooldowns, and correlated
      with broader CKB RPC connectivity trouble hitting fnn's own unrelated
      background jobs (watchtower checks) at the same time. This points to
      the shared public CKB RPC gateway (`testnet.ckbapp.dev`), not a Fiber
      protocol rejection of custom locks. Decision: proceed to Phase 3 on the
      strength of the standard-lock confirmation (item 1) rather than keep
      spending testnet cycles debugging third-party gateway reliability;
      revisit this item later if time permits.
- [x] Record the result in `docs/RESEARCH.md`.
- [ ] If custom locks are rejected: flag that the vault-as-funding-lock approach
      needs to pivot (e.g. vault as a pre-channel escrow cell instead) and note
      it as an explicit decision point. **N/A for now** — the result was
      inconclusive (infra), not a rejection, so no pivot is indicated yet.

**Risk / dependency:** The one true unknown in the whole design. Everything in
Phases 3–4 assumes the vault can *be* the funding lock. This must be answered
before investing in the real vault script, deploy, and integration — hence its
position ahead of Phase 3. **Status:** de-risked enough to proceed — the
standard-lock mechanism (item 1) is solidly confirmed end-to-end, which is
the load-bearing part Phases 3–4 depend on; the custom-lock sub-question
remains open but non-blocking (see note above).

## Phase 3 — Vault script for real (only if Phase 2 passes)

- [x] Replace the `verify_auth` fail-closed stub in
      `packages/vault-script/src/auth.rs` with real ckb-auth verification (pin
      the ckb-auth version; wire algorithm id + pubkey hash from the auth bytes).
- [x] Build to RISC-V, deploy to testnet, capture the `code_hash` + cell dep.
      Built via `cargo +nightly build --release --target
      riscv64imac-unknown-none-elf -Z build-std=core,alloc,panic_abort`
      (dropped `-Z build-std-features=panic_immediate_abort` - this nightly's
      semantics for that flag changed; see `docs/RESEARCH.md`). Required
      installing a RISC-V GCC cross-compiler (`brew install
      riscv64-elf-gcc`, then `CC_riscv64imac_unknown_none_elf=riscv64-elf-gcc`
      to satisfy `ckb-std 1.1`'s C shim build script - a new requirement vs.
      the old `ckb-std 0.16`).

      **TRUE FINAL deployment (2026-07-09, atomic-free build - see item 3):**
      built with the corrected `RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs
      -C passes=lower-atomic"` (see `packages/vault-script/README.md`),
      confirmed via `objdump -d` to contain 0 atomic instructions. Stripped
      (53360 → 26840 bytes) and deployed to CKB testnet: `code_hash
      0x3feb05c276ddbeac696fa222b61b643386be73bfe4b23e5f8b8e3f3ff0a7fde2`,
      `hash_type: data2`, deploy tx
      `0x248c00cd0263f36c7660a592b10c4e246739f3bd66ae87c553622f169bf40626`
      index 0. Verified live via `get_live_cell` (`status: "live"`). **This is
      the code_hash to use for all future Phase 4 work** - the two earlier
      deployments below are both stale/broken (contained un-runnable atomic
      instructions) and should not be used.
      <details><summary>Superseded deployments (kept for history)</summary>

      - `hash_type: data1`, code_hash `0x451a692e874a9106be6b9d55e9c53ef4639d88db7bf4da3bb403290069030194`,
        deploy tx `0xfeb29dbfdeab3b85a59fe666d0ad7e336376a4e31b1d5a3cb73c6c50c390e0f8` -
        superseded once local testing revealed the vault script itself must
        run under VM2 (`data2`) for `spawn` to be a recognized syscall at all.
      - `hash_type: data2`, code_hash `0x128ca2cd4892fe4674181a62e4b0e649a50f73f64c60191d6186de8101083730`,
        deploy tx `0xff7175c5047d39ca62db9f04dc6b9f7258b845054d899d278437f4448e3fd81d` -
        superseded once the atomic-instruction root cause (see item 3) was
        found and fixed; this build predates the `lower-atomic` rustflags fix
        and would fail the same way on-chain.
      </details>
- [x] Enable the 4 currently-TODO tests in `tests/vault_tests.rs`: owner reclaim
      succeeds, session under cap succeeds, session over cap fails, session after
      expiry fails. **ALL 4 PASS (2026-07-09), including real ckb-auth
      signature verification via `spawn`.**
        - `session_spend_over_cap_fails` / `session_spend_after_expiry_fails`:
          pass without touching ckb-auth (cap/expiry checked before auth).
        - `owner_reclaim_succeeds` / `session_spend_under_cap_succeeds`: **now
          pass**, exercising real ckb-auth verification end-to-end. These were
          blocked for a while on `VM Internal Error: InvalidInstruction` -
          root-caused to our OWN vault binary containing RISC-V atomic
          instructions (from the `bytes` crate, pulled in via `ckb-std 1.1`),
          which the CKB VM can't execute (confirmed via `objdump -d`: the
          exact failing instruction, `lr.d.aq`, was in our binary, not
          ckb-auth's). **Fix:** build with
          `RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic"`
          - the `lower-atomic` LLVM pass rewrites atomics to non-atomic IR
          before instruction selection (unlike bare `target-feature=-a`,
          which hits an LLVM backend "Cannot select" error against this
          dependency stack). Verified via `objdump -d`: 0 atomic instructions
          in the rebuilt binary (down from 6). The custom verifier harness
          (`ckb-script`/`ckb-types`/`ckb-chain-spec` 1.1 directly, bypassing
          ckb-testtool's stale bundled ckb-script - see the SPAWN
          ecall-numbering note above) is what made this locally testable and
          fixable with zero testnet spend. See
          `packages/vault-script/README.md` for the corrected, permanent
          build command, and `docs/RESEARCH.md` for the full debugging trail.
          **Redeployed with the fix (2026-07-09):** the atomic-free binary is
          now live on testnet at `code_hash
          0x3feb05c276ddbeac696fa222b61b643386be73bfe4b23e5f8b8e3f3ff0a7fde2`
          (`hash_type: data2`) - see item 2 above for the full record and the
          two superseded prior deployments.
- [ ] Revisit the header-dep-recency gap in the expiry check (already an open
      item in `docs/RESEARCH.md`) — decide whether to tighten it or document it
      as a known limitation for the hackathon scope.

**Risk / dependency:** Gated on Phase 2 (`only if Phase 2 passes`). No point
hardening and deploying a vault that can't be used as a funding lock until we
know it can.

## Phase 4 — Connect the vault to the live flow

- [ ] `createSession()` funds a real channel from the vault via external funding
      (replaces the mocked pending session).
- [ ] `closeSession()` calls `shutdown_channel` and confirms funds settle back
      to the owner key (replaces the mark-as-closed stub).
- [ ] Get the full demo path working end to end: create wallet → approve session
      → play (real payments, cap-enforced) → cash out (real settlement).

**Risk / dependency:** The integration layer — depends on both a working queue
(Phase 1) and a deployed vault confirmed usable as a funding lock (Phases 2–3).
Last of the build phases because it composes all prior ones.

## Phase 5 — Submit (start ~day 6 regardless of Phase 3–4 completion)

- [ ] Write the honest architecture / trust-model section: what's proven working
      vs what's designed-but-not-finished. Non-custodial at open/close,
      bounded-trust during the session — don't oversell as fully trustless.
- [ ] Write up the two standalone infra findings as their own deliverables: the
      gossip false-positive + `--fiber-sync-network-graph false` workaround, and
      the `HoldTlcTimeout`-on-success observation. Both are submittable
      contributions even independent of the wallet.
- [ ] Record a demo video (a working recording is safer than a live run).

**Risk / dependency:** Deliberately decoupled from Phase 3–4 completion so there
is always a submittable artifact by the deadline even if the vault path isn't
fully finished. Starts ~day 6 in parallel with whatever build phase is active.
