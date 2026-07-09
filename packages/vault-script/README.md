# vault-script

CKB lock script for Fikey's vault. See the module docs in `src/main.rs` for
the spending-path logic, and the root `docs/RESEARCH.md` for open questions
(ckb-auth wiring, header-dep recency for expiry checks).

## Building / checking

This crate has three distinct build modes, controlled by Cargo features:

- **Typecheck (host target, fast feedback while developing):**
  ```sh
  cargo check --features library
  ```
  Compiles in ordinary std mode so IDE tooling and `cargo check` work
  without a RISC-V toolchain. This does not produce a deployable binary.

- **Integration tests:**
  ```sh
  cargo test --no-default-features --features library --test vault_tests
  ```
  `--no-default-features` excludes the `contract` feature so the bin target
  (which has no entry point in library mode) isn't built - see the
  `required-features` comment in `Cargo.toml`. Runs the real compiled RISC-V
  binary (built below) through a custom local verifier harness - build the
  RISC-V binary **first**, or these tests panic trying to read it. All 4
  tests pass, including the two that exercise real ckb-auth signature
  verification via `spawn`.

- **Real deployable contract binary:** requires the RISC-V target, nightly +
  `build-std` (no_std binaries aren't prebuilt for this target), a RISC-V
  GCC cross-compiler (`ckb-std 1.1`'s C shim build script needs one), and
  specific `RUSTFLAGS` (the binary contains RISC-V atomic instructions from
  the `bytes` crate that the CKB VM can't execute otherwise - see
  `docs/RESEARCH.md` "vault-script build/toolchain notes"):
  ```sh
  rustup toolchain install nightly
  rustup component add rust-src --toolchain nightly
  rustup target add riscv64imac-unknown-none-elf --toolchain nightly
  brew install riscv64-elf-gcc
  RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic" \
    CC_riscv64imac_unknown_none_elf=riscv64-elf-gcc \
    cargo +nightly build --release --target riscv64imac-unknown-none-elf \
    -Z build-std=core,alloc,panic_abort
  ```
  `-C passes=lower-atomic` rewrites atomic operations to non-atomic ones at
  the LLVM IR level (before instruction selection) - this is required, not
  optional; without it the binary contains `lr.d`/`sc.d`/`amo*` instructions
  that fail with `VM Internal Error: InvalidInstruction` at runtime (the CKB
  VM's `ScriptVersion` never enables the atomic ISA extension). Don't use
  plain `target-feature=-a` instead - it hits an LLVM backend "Cannot
  select" error against this dependency stack (`ckb-std 1.1` +
  `ckb-auth-rs`), because that approach removes the atomic instructions from
  the target's ISA entirely rather than rewriting the IR, and the backend
  can't find a substitute instruction for `bytes`'s Arc-refcounting atomic.

  The `CC_riscv64imac_unknown_none_elf` env var is needed because `cc-rs`
  looks for `riscv64-unknown-elf-gcc` but Homebrew's package is named
  `riscv64-elf-gcc` (no "unknown" vendor component). Do **not** add
  `-Z build-std-features=panic_immediate_abort` (worked in the original
  scaffold plan, broke on a later nightly snapshot - `[profile.release]`'s
  `panic = "abort"` is sufficient without it).

  A plain `cargo check`/`cargo build` on the host target (no features) will
  fail with `panic_handler` / unwinding errors - that's expected, not a bug;
  it just means you're not cross-compiling for CKB-VM.

  Strip before deploying to reduce on-chain size/cost:
  ```sh
  riscv64-elf-strip -s -o vault-script-stripped \
    target/riscv64imac-unknown-none-elf/release/vault-script
  ```
  **Note:** the vault cell already deployed on testnet (see
  `docs/EXECUTION_PLAN.md` Phase 3 item 2) predates this rustflags fix and
  still contains the un-runnable atomics - it needs to be redeployed with a
  binary built using the command above before the real, on-chain auth path
  will work.
