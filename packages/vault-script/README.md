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
  `required-features` comment in `Cargo.toml`. The four placeholder tests in
  `tests/vault_tests.rs` currently fail on purpose (`panic!("TODO: ...")`)
  since `verify_auth` is a hard-failing stub; that's expected until it's
  wired up.

- **Real deployable contract binary:** requires the RISC-V target and
  nightly + `build-std` (no_std binaries aren't prebuilt for this target):
  ```sh
  rustup target add riscv64imac-unknown-none-elf --toolchain nightly
  cargo +nightly build --release --target riscv64imac-unknown-none-elf \
    -Z build-std=core,alloc,panic_abort -Z build-std-features=panic_immediate_abort
  ```
  A plain `cargo check`/`cargo build` on the host target (no features) will
  fail with `panic_handler` / unwinding errors - that's expected, not a bug;
  it just means you're not cross-compiling for CKB-VM.
