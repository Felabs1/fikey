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
- [x] ~~Repeat with a **non-standard / custom** lock script to confirm Fiber
      accepts a custom `funding_lock_script` (+ `funding_lock_script_cell_deps`).~~
      **RESOLVED 2026-07-10 — answered by Phase 4 itself: custom locks WORK.**
      The vault script (custom code_hash, `data2`, spawn-based ckb-auth)
      funded real channels end-to-end repeatedly (Phase 4 items 1-3); Fiber
      treats the funding lock as opaque, and every failure en route was our
      own script/client bug, never a Fiber rejection. The earlier
      `always_success` attempt below stands as recorded (inconclusive,
      infra-blocked) but is now moot.
      <details><summary>Original 2026-07-09 inconclusive attempt (kept for history)</summary> A real `always_success` binary was deployed to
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
      </details>
- [x] Record the result in `docs/RESEARCH.md`.
- [x] If custom locks are rejected: flag that the vault-as-funding-lock approach
      needs to pivot (e.g. vault as a pre-channel escrow cell instead) and note
      it as an explicit decision point. **RESOLVED 2026-07-10: no pivot needed
      — custom locks confirmed working (see item 2).**

**Risk / dependency:** The one true unknown in the whole design. Everything in
Phases 3–4 assumes the vault can *be* the funding lock. This must be answered
before investing in the real vault script, deploy, and integration — hence its
position ahead of Phase 3. **Status: FULLY RESOLVED (2026-07-10)** — the
standard-lock mechanism was confirmed first (item 1), and the custom-lock
question was definitively answered by Phase 4 running the vault itself as the
funding lock end-to-end. The design's one true unknown is closed: yes, Fiber
accepts a custom funding lock.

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

      **CURRENT deployment (2026-07-10, after two Phase 4 script fixes - see
      Phase 4 item 1):** `code_hash
      0x55b94fe60af6576e0ccf168dfe3721436eb384aefe18a9c23708f00d8148c32c`,
      `hash_type: data2`, deploy tx
      `0x3ada53ced9686aa4a297dc55b1750b685d312c5c6de455e1ecd6bfa002b57b27`
      index 0 (27056 bytes stripped). Same atomic-free build flags as before
      (`RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic"`,
      see `packages/vault-script/README.md`), plus two behavioral fixes found
      live during Phase 4 item 1: missing-header-dep = skip expiry check (not
      hard-fail), and GroupInput-scoped cap accounting. **This is the
      code_hash for all current/future work** - everything below is
      stale/broken and should not be used.
      <details><summary>Superseded deployments (kept for history)</summary>

      - `hash_type: data2`, code_hash `0x31c013deafae73fa10f9996f89f555b14f8fab908fd515ea9706f1d741bdaa69`,
        deploy tx `0x2c3223f08c77c5dd56975749ca7f977833f9c24e182872970caccec4ad09648c` -
        header-dep fix only; superseded when the live cap-check bug (counting
        a co-signing peer's own change against the vault's cap) was found and
        fixed (Phase 4 item 1).
      - `hash_type: data2`, code_hash `0x3feb05c276ddbeac696fa222b61b643386be73bfe4b23e5f8b8e3f3ff0a7fde2`,
        deploy tx `0x248c00cd0263f36c7660a592b10c4e246739f3bd66ae87c553622f169bf40626` -
        the "atomic-free" Phase 3 deployment; superseded when Phase 4 item 1
        found `check_not_expired` hard-fails without a header dep, which
        Fiber's external-funding flow can never supply.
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
- [x] Revisit the header-dep-recency gap in the expiry check (already an open
      item in `docs/RESEARCH.md`) — decide whether to tighten it or document it
      as a known limitation for the hackathon scope. **DECISION (2026-07-09):
      document as a known limitation, not fixed.** Researched both
      mitigations this item originally floated (bounding the header dep
      against a `since` value; redesigning around an absolute-timestamp
      `since` on the input) - neither actually closes the gap, since `since`
      is only ever a consensus-enforced lower bound ("not before"), never
      proof of real elapsed time; an attacker anchoring both a header dep
      and a `since` value arbitrarily far in the past still passes either
      check trivially. Cross-checked the standard CKB cheque lock's own
      claim/refund deadline (`ckb-sdk-rust::tx_builder::cheque`) as the
      closest real precedent - it sidesteps the identical problem (a new
      right appears after a timeout) rather than solving it (an existing
      right being revoked), confirming there's no clean native CKB primitive
      for what session-key revocation needs. This is a structural limitation
      of CKB's script model (no trusted current-time oracle inside a
      deterministic VM), not an oversight fixable with a quick tightening
      pass - a real fix needs an actual trusted timestamp source, out of
      scope for the hackathon. **Accepted because it doesn't compromise the
      vault's core guarantee:** `check_cap` is fully independent of
      `check_not_expired` and stays sound regardless - even a session key
      that bypasses expiry can never move more than `cap` out of the vault.
      Documented in `packages/vault-script/src/entry.rs` (inline) and
      `docs/RESEARCH.md` (full reasoning, for the Phase 5 honest writeup).

**Risk / dependency:** Gated on Phase 2 (`only if Phase 2 passes`). No point
hardening and deploying a vault that can't be used as a funding lock until we
know it can.

## Phase 4 — Connect the vault to the live flow

- [x] `createSession()` funds a real channel from the vault via external funding
      (replaces the mocked pending session). **VERIFIED LIVE (2026-07-10):**
      channel `0x754bfc4c87788fad3e6290ae645c82114e308077e3f82b0c829969847c15023c`
      reached `ChannelReady` on both nodes, funded by the real vault cell via
      the session key (path_flag 1) with zero owner interaction; the vault
      cell was confirmed spent on-chain (`get_live_cell` → `unknown`, funding
      outpoint `0x86bf41ed2aecc62ae8c0cbd36b2558943fc3e39b1b7df1f71ad2f2bab3068a45:0`).
      Implementation: `packages/session/src/session.ts` (`createSession`),
      `channel-rpc.ts` (confirmed RPC shapes), `vault.ts` (real client-side
      signing, cap/expiry parsed from vault args). Getting here surfaced and
      fixed **four real bugs**, each root-caused from live node logs (full
      details in `docs/RESEARCH.md` "vault as external funding lock - live
      integration findings"):
        1. Vault script hard-failed without a header dep (`MissingHeaderDep`,
           exit 9) - but Fiber's `submit_signed_funding_tx` rejects any raw-tx
           change beyond witnesses ("only witnesses may change"), so a header
           dep can never be supplied on this path. Fixed in `entry.rs`:
           missing header dep = skip the expiry check (cap still binds);
           redeployed.
        2. `check_cap` counted a co-signing peer's own change as "leaving the
           vault" (`CapExceeded`, exit 12) - Fiber's external-funding flow
           always bundles the peer's own reserve input + change into the same
           tx (~8000 CKB counted against a 300 CKB cap). Fixed in `entry.rs`:
           leaving = vault's own GroupInput capacity - vault's own change;
           redeployed (current code_hash `0x55b94fe6...`).
        3. `vault.ts` sighash placeholder kept `path_flag` non-zero, but
           ckb-auth's `generate_sighash_all` zeros the ENTIRE lock field
           before hashing (`AuthFailed`, exit 10). Fixed: zero all 66 bytes.
        4. noble-curves v2's `secp256k1.sign()` prehashes with sha256 by
           default, so the signature was over `sha256(sighash)` instead of
           the raw blake2b sighash (`AuthFailed`, exit 10, persisting after
           fix 3). Fixed: `prehash: false`. Isolated via a host-side
           recover-and-compare test before rerunning live.
      Also learned operationally: incomplete open attempts leave the funding
      cell reserved until `abandon_channel` is called on BOTH nodes, and
      Fiber's default funding fee estimate under-budgets our 66-byte witness
      by exactly 1 shannon (fixed via `funding_fee_rate: 2000`). Two new
      Rust tests cover fixes 1-2 (6/6 pass against the deployed binary).
- [x] `closeSession()` calls `shutdown_channel` and confirms funds settle back
      to the owner key (replaces the mark-as-closed stub). **VERIFIED LIVE
      (2026-07-10), full lifecycle in one process:** `createSession()` →
      channel `0x95877949d5f46ad44c00185bb2c4b60b20d1359ebd14c0858a1cf2110c5f9346`
      `ChannelReady` → `closeSession()` → `ShuttingDown` → `Closed` on both
      nodes → settlement tx `0xc176d7eba12a054616f5e8a1a7e134e7134e405066f701e639d6fc1a511f12e3`
      committed on-chain, spending the channel funding outpoint
      (`0xa11da9e2...:0`) and paying 249.99999472 CKB to the owner's standard
      secp256k1 address (args = the owner pubkey hash from the vault args -
      fnn's `ShutdownChannelParams.close_script` only supports
      secp256k1_blake160_sighash_all "for now", per its own field docs).
      RPC shape: `shutdown_channel { channel_id, close_script, fee_rate,
      force? }`, returns null; completion tracked by polling `list_channels`
      with `include_closed: true` until `state_name == "Closed"`. Default
      1000 shannons/KW close fee was sufficient (close tx witnesses are
      standard-size - signed by the nodes' funding lock, not the vault).
      **Fifth live bug found and fixed on the way (client-side only, no
      redeploy):** a prior session's funding tx leaves a change cell under
      the SAME vault lock, and Fiber's builder collects multiple vault cells
      into one funding tx - two same-lock inputs form one script group, and
      ckb-auth's sighash covers ALL group witnesses, but `vault.ts` only
      hashed the first (funding tx rejected with `AuthFailed`, exit 10,
      root-caused via `open_channel_with_external_funding` tx-dump showing 2
      vault inputs). Fixed with a faithful multi-input
      `generate_sighash_all` in `vault.ts`; the next run had two vault
      inputs again and succeeded. See docs/RESEARCH.md finding 5.
- [x] Get the full demo path working end to end: create wallet → approve session
      → play (real payments, cap-enforced) → cash out (real settlement).
      **VERIFIED LIVE IN THE BROWSER (2026-07-10)**, user-clicked through all
      four buttons at `pnpm --filter demo dev` (http://localhost:5173):
      channel `0x65e88042...` opened from the vault (2 vault cells collected,
      ChannelReady in 60s), 3 real invoice-backed payments all `Success`,
      cooperative close settled in 51s - settlement cell
      `0x58c5bc43...:0` (249.99999472 CKB) confirmed on the owner's standard
      address via the indexer. Demo wiring: real vault config in
      `apps/demo/src/main.ts`, three Vite dev proxies (`/rpc` → node1,
      `/rpc-receiver` → node2 for invoice creation, `/ckb-rpc` → CKB testnet
      gateway for funding-tx signing). Also added `onProgress` to the SDK
      (`SessionConfig.onProgress` + `closeSession(id, onProgress?)`) so apps
      can stream open/close stages to their UI - the demo log panel narrates
      `CollaboratingFundingTx → AwaitingChannelReady → Channel ready`.
      **Two more Fiber minimums discovered live (documented in
      docs/RESEARCH.md):** raw funding amount must be >= 120 CKB, and the
      acceptor's auto-accept minimum (node2: 100 CKB) applies to the
      EFFECTIVE amount (funding - 120 CKB) - under 220 CKB total the open
      silently stalls "pending manual acceptance" until it times out. Demo
      funds 250 CKB (effective 130). Notes: "Create Wallet" remains the
      scaffold's stub keypair (cosmetic - the real owner/session keys are
      the fixed test keys committed in the vault args); payment routing
      picks whichever node1↔node2 channel Fiber prefers, session cap
      accounting in the SDK bounds the spend either way.

**Risk / dependency:** The integration layer — depends on both a working queue
(Phase 1) and a deployed vault confirmed usable as a funding lock (Phases 2–3).
Last of the build phases because it composes all prior ones.

## Phase 5 — Submit (start ~day 6 regardless of Phase 3–4 completion)

- [ ] Write the honest architecture / trust-model section: what's proven working
      vs what's designed-but-not-finished. Non-custodial at open/close,
      bounded-trust during the session — don't oversell as fully trustless.
      Must include the product-gap analysis surfaced 2026-07-10: what exists
      is the enforcement layer + SDK (the "account contract" half of a
      Cartridge analogy); the consumer shell (hosted nodes, passkey wallet,
      approval UI) is the roadmap half — Phase 6 builds the demo-grade
      version of that shell.
- [ ] Write up the two standalone infra findings as their own deliverables: the
      gossip false-positive + `--fiber-sync-network-graph false` workaround, and
      the `HoldTlcTimeout`-on-success observation. Both are submittable
      contributions even independent of the wallet.
- [ ] Record a demo video — against the Phase 6 product experience, not the
      bare dev demo page.

## Phase 6 — Product experience (added 2026-07-10: remote, consumer-facing)

Goal: judges (and any visitor with the link) experience Fikey the way a
player would — wallet, one approval, a playable game with instant per-round
micro-payments, cash out — with zero developer jargon and without running
anything locally.

**ARCHITECTURE PIVOT (2026-07-10, user direction):** move from "demo app
that imports the SDK directly" to a **Cartridge-style iframe keychain**. The
wallet is now its own app at its own origin (`apps/wallet`), embedded
cross-origin as an iframe so the browser isolates its keys from any game.
Games embed `@fikey/connect` (a tiny postMessage SDK) — they render a
Connect button, request a session, and pay invoices, and **never see keys**.
Funding switched to **self-custodial external-faucet**: the user funds their
own owner address (public Nervos testnet faucet), and the keychain builds the
vault-creation tx signed by the owner key in-browser (relay faucet demoted to
an optional dev top-up). UI restyled to **NOIR** (monochrome, minimal — the
earlier glassmorphic kit was rejected as looking "AI-coded"). Full developer
integration guide written at `docs/INTEGRATION.md`.

- [x] **Fikey Kit** (`packages/kit`): framework-free UI component layer.
      **DONE, restyled to NOIR (2026-07-10)** after the first glassmorphic
      pass was rejected. Monochrome/minimal design: near-black stage,
      bone-white text, hairline borders, no gradients/glow/glass, faint
      signal colors only. Components: panel shell, stepper, feature tile +
      big amount, stat tiles, row list, buttons, status pill, budget bar,
      approval modal, toasts, status feed. One `:root` token block; all
      user-facing copy speaks CKB, never shannons/invoices/channels.
- [x] **`@fikey/connect`** (new package): the embeddable integration SDK a
      game installs. Renders + controls the keychain iframe, speaks the
      postMessage protocol (`src/protocol.ts`), exposes
      `connect/getAccount/startSession/pay/cashOut/on`. **DONE, typechecks +
      builds.** Keys never cross the boundary — only address, session status,
      pay results.
- [x] **Keychain wallet** (`apps/wallet`, own origin :5175): real in-browser
      owner+session keygen (WebCrypto, localStorage in the wallet origin so
      games can't read them), the NOIR connect/fund/approve/cash-out screens,
      the postMessage handler, and **self-custodial funding** — builds the
      vault-creation tx from the user's own balance (owner-signed) rather
      than an operator faucet. Fund screen offers the external Nervos faucet
      + an optional instant dev top-up. **DONE, typechecks + builds; pending
      user click-through of the full iframe flow.**
- [x] **RPC relay backend** (`apps/relay`): zero-dep `node:http` service that
      proxies ONLY a whitelist of RPC methods to node1/node2/CKB (raw node
      RPC never exposed), serves the built keychain/game, and offers the
      faucet + dev top-up. **DONE + VERIFIED LIVE (2026-07-10):** allowed
      methods pass, `open_channel`/`send_transaction`-on-Fiber correctly
      403'd, `send_transaction` on CKB L1 allowed (needed for owner-signed
      vault creation; safe — permissionless mempool submit), `/api/topup`
      sent 450 CKB on-chain to a fresh address, 60s/IP rate limits return
      429. Env-configurable (PORT, FIBER_NODE_URL, FIBER_RECEIVER_URL,
      CKB_RPC_URL, FAUCET_KEY_FILE, APP_DIST).
- [x] **The game** (`apps/arcade`, :5174): Quick Draw reaction game,
      **reworked as a true third-party integration** — uses only
      `@fikey/connect` + `@fikey/kit`, no direct SDK/key access. Connect →
      start session → play (each round: create invoice on the game's receiver
      node, `fikey.pay`, arm the arena) → cash out with explorer link. Live
      budget bar driven by wallet `session` events. **DONE, typechecks +
      builds; pending user click-through.**
- [x] **Integration docs** (`docs/INTEGRATION.md`): comprehensive
      developer guide — mental model, quick start, full `@fikey/connect` API,
      invoice/charging, the kit, external-faucet funding, operator hosting
      guide, honest trust model. **DONE.**
- [ ] **Deploy**: runbook + config for VPS (nodes + relay + keychain) and/or
      Render (static app), with tunnel fallback. User provisions the machine;
      code + runbook come from this phase.

**Scope boundaries (stated to the user, kept honest in the pitch):**
one-directional payments only (player→game; payouts/P2P are a designed
extension - the SDK's `spent` accounting doesn't track receiving yet);
multiplayer works today in the sense that matters at the wallet layer (N
players = N independent sessions/channels in parallel); the "consumer never
runs a node" property holds because the OPERATOR runs the nodes - the trust
model stays bounded-by-cap as documented in Phase 5's writeup.

**Risk / dependency:** Pure product engineering on top of the proven Phase
1-4 mechanism - no new protocol unknowns. Biggest schedule risk is UI
polish time; biggest operational risk is node uptime during judging (VPS or
tunnel discipline).

**Risk / dependency:** Deliberately decoupled from Phase 3–4 completion so there
is always a submittable artifact by the deadline even if the vault path isn't
fully finished. Starts ~day 6 in parallel with whatever build phase is active.
