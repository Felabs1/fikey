//! Integration tests for the vault lock script, verified through a small
//! custom CKB-VM verifier harness (not ckb-testtool - see Cargo.toml's
//! dev-dependencies comment: ckb-testtool bundles a stale ckb-script whose
//! SPAWN ecall constant (2101) predates a renumbering ckb-std 1.1 already
//! uses (2601); testing against the stale constant would validate a
//! DIFFERENT ecall number than what the real deployed contract actually
//! uses). This harness uses ckb-script/ckb-types/ckb-chain-spec 1.1 directly
//! - the same generation as ckb-std 1.1 - so what's tested here is exactly
//! what's deployed.
//!
//! Runs the real compiled RISC-V binary, including its `spawn` call into a
//! real ckb-auth binary (`tests/fixtures/ckb-auth`, the exact bytes deployed
//! on testnet at
//! `0x12c569a258dd9c5bd99f632bb8314b1263b90921ba31496467580d6b79dd14a7`,
//! matching `auth.rs`'s hardcoded `CKB_AUTH_CODE_HASH`).
//!
//! Host-side, this file replicates `ckb_auth_rs::generate_sighash_all`'s
//! algorithm to compute the message to sign (that function itself is
//! `target_arch = "riscv64"`-gated and unusable from test code) - see
//! `sighash_message` below. Simplified for our test transactions' shape:
//! exactly one input (the vault cell) and one witness, so the "remaining
//! group witnesses" / "witnesses beyond input count" loops in the real
//! algorithm never contribute anything.

use blake2b_ref::Blake2bBuilder;
use ckb_chain_spec::consensus::ConsensusBuilder;
use ckb_script::{TransactionScriptsVerifier, TxVerifyEnv};
use ckb_traits::{CellDataProvider, ExtensionProvider, HeaderProvider};
use ckb_types::{
    bytes::Bytes,
    core::{
        cell::{CellMeta, CellMetaBuilder, ResolvedTransaction},
        hardfork::{HardForks, CKB2021, CKB2023},
        Capacity, Cycle, DepType, HeaderBuilder, HeaderView, ScriptHashType, TransactionBuilder,
        TransactionView,
    },
    packed::{Byte32, CellDep, CellInput, CellOutput, OutPoint, Script, WitnessArgs},
    prelude::*,
};
use rand::{thread_rng, Rng};
use secp256k1::{Message, PublicKey, Secp256k1, SecretKey};
use std::collections::HashMap;
use std::sync::Arc;

const MAX_CYCLES: u64 = 200_000_000;
const CKB_PERSONALIZATION: &[u8] = b"ckb-default-hash";

fn ckb_blake2b256(data: &[u8]) -> [u8; 32] {
    let mut ctx = Blake2bBuilder::new(32).personal(CKB_PERSONALIZATION).build();
    ctx.update(data);
    let mut out = [0u8; 32];
    ctx.finalize(&mut out);
    out
}

fn blake160(pubkey: &PublicKey) -> [u8; 20] {
    let hash = ckb_blake2b256(&pubkey.serialize());
    let mut out = [0u8; 20];
    out.copy_from_slice(&hash[..20]);
    out
}

fn random_out_point() -> OutPoint {
    let mut rng = thread_rng();
    let mut buf = [0u8; 32];
    rng.fill(&mut buf);
    OutPoint::new(buf.pack(), 0)
}

fn load_vault_binary() -> Bytes {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/target/riscv64imac-unknown-none-elf/release/vault-script"
    );
    std::fs::read(path)
        .unwrap_or_else(|e| {
            panic!(
                "failed to read compiled vault-script binary at {path}: {e} \
                 (run the real RISC-V build first - see README.md)"
            )
        })
        .into()
}

fn load_ckb_auth_binary() -> Bytes {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/ckb-auth");
    std::fs::read(path)
        .unwrap_or_else(|e| panic!("failed to read ckb-auth fixture at {path}: {e}"))
        .into()
}

/// 78-byte VaultArgs layout per args.rs.
fn build_vault_args(owner_hash: [u8; 20], session_hash: [u8; 20], cap: u128, expiry_ms: u64) -> Bytes {
    let mut buf = Vec::with_capacity(78);
    buf.push(0u8); // version
    buf.push(0u8); // owner_auth algorithm_id (Ckb)
    buf.extend_from_slice(&owner_hash);
    buf.push(0u8); // session_auth algorithm_id (Ckb)
    buf.extend_from_slice(&session_hash);
    buf.extend_from_slice(&cap.to_le_bytes());
    buf.extend_from_slice(&expiry_ms.to_le_bytes());
    buf.extend_from_slice(&[0u8; 11]); // reserved
    assert_eq!(buf.len(), 78);
    Bytes::from(buf)
}

/// 66-byte WitnessArgs.lock content per witness.rs: 1-byte path flag + 65-byte signature.
fn build_witness_lock(path_flag: u8, signature: [u8; 65]) -> Bytes {
    let mut buf = Vec::with_capacity(66);
    buf.push(path_flag);
    buf.extend_from_slice(&signature);
    Bytes::from(buf)
}

/// Replicates ckb_auth_rs::generate_sighash_all for a tx with exactly one
/// input (the vault cell) and one witness (at index 0).
fn sighash_message(tx: &TransactionView, witness_lock_len: usize) -> [u8; 32] {
    let placeholder_witness_args = WitnessArgs::new_builder()
        .lock(Some(Bytes::from(vec![0u8; witness_lock_len])).pack())
        .build();
    let witness_bytes = placeholder_witness_args.as_bytes();

    let mut ctx = Blake2bBuilder::new(32).personal(CKB_PERSONALIZATION).build();
    ctx.update(tx.hash().as_slice());
    ctx.update(&(witness_bytes.len() as u64).to_le_bytes());
    ctx.update(&witness_bytes);
    let mut msg = [0u8; 32];
    ctx.finalize(&mut msg);
    msg
}

fn sign_recoverable(msg: [u8; 32], seckey: &SecretKey) -> [u8; 65] {
    let secp = Secp256k1::new();
    let message = Message::from_digest(msg);
    let (recovery_id, sig_bytes) = secp
        .sign_ecdsa_recoverable(&message, seckey)
        .serialize_compact();
    let mut out = [0u8; 65];
    out[..64].copy_from_slice(&sig_bytes);
    out[64] = recovery_id.to_i32() as u8;
    out
}

/// Minimal CKB-VM verification context: just enough cell/header bookkeeping
/// to resolve and verify a transaction, using ckb-script/ckb-types 1.1
/// directly (matching ckb-std 1.1's syscall numbering) rather than
/// ckb-testtool's stale bundled ckb-script. Mirrors ckb-testtool's own
/// `Context` (deploy_cell/create_cell/verify_tx), trimmed to what these
/// tests need (no Type-hash / dep-group support, since the vault and
/// ckb-auth are both referenced by data hash).
#[derive(Clone, Default)]
struct MiniContext {
    cells: HashMap<OutPoint, (CellOutput, Bytes)>,
    headers: HashMap<Byte32, HeaderView>,
}

impl MiniContext {
    fn deploy_cell(&mut self, data: Bytes) -> OutPoint {
        let out_point = random_out_point();
        let cell = CellOutput::new_builder().build();
        let occupied_capacity = cell
            .occupied_capacity(Capacity::bytes(data.len()).expect("data occupied capacity"))
            .expect("cell capacity");
        let cell = cell.as_builder().capacity(occupied_capacity.as_u64()).build();
        self.cells.insert(out_point.clone(), (cell, data));
        out_point
    }

    fn create_cell(&mut self, cell: CellOutput, data: Bytes) -> OutPoint {
        let out_point = random_out_point();
        self.cells.insert(out_point.clone(), (cell, data));
        out_point
    }

    fn insert_header(&mut self, header: HeaderView) {
        self.headers.insert(header.hash(), header);
    }

    fn build_resolved_tx(&self, tx: &TransactionView) -> ResolvedTransaction {
        let resolved_inputs = tx
            .inputs()
            .into_iter()
            .map(|input| {
                let previous_output = input.previous_output();
                let (output, data) = self.cells.get(&previous_output).unwrap();
                CellMetaBuilder::from_cell_output(output.to_owned(), data.to_vec().into())
                    .out_point(previous_output)
                    .build()
            })
            .collect();
        let resolved_cell_deps = tx
            .cell_deps()
            .into_iter()
            .map(|cell_dep| {
                let out_point = cell_dep.out_point();
                let (output, data) = self.cells.get(&out_point).unwrap();
                CellMetaBuilder::from_cell_output(output.to_owned(), data.to_vec().into())
                    .out_point(out_point)
                    .build()
            })
            .collect();
        ResolvedTransaction {
            transaction: tx.clone(),
            resolved_cell_deps,
            resolved_inputs,
            resolved_dep_groups: vec![],
        }
    }

    fn verify_tx(&self, tx: &TransactionView, max_cycles: u64) -> Result<Cycle, ckb_error::Error> {
        let resolved_tx = self.build_resolved_tx(tx);
        let consensus = ConsensusBuilder::default()
            .hardfork_switch(HardForks {
                ckb2021: CKB2021::new_dev_default(),
                ckb2023: CKB2023::new_dev_default(),
            })
            .build();
        let tip = HeaderBuilder::default().number(0u64).build();
        let tx_verify_env = TxVerifyEnv::new_submit(&tip);
        let verifier = TransactionScriptsVerifier::new(
            Arc::new(resolved_tx),
            self.clone(),
            Arc::new(consensus),
            Arc::new(tx_verify_env),
        );
        verifier.verify(max_cycles)
    }
}

impl CellDataProvider for MiniContext {
    fn load_cell_data(&self, cell: &CellMeta) -> Option<Bytes> {
        cell.mem_cell_data
            .as_ref()
            .map(|data| Bytes::from(data.to_vec()))
            .or_else(|| self.get_cell_data(&cell.out_point))
    }

    fn get_cell_data(&self, out_point: &OutPoint) -> Option<Bytes> {
        self.cells.get(out_point).map(|(_, data)| Bytes::from(data.to_vec()))
    }

    fn get_cell_data_hash(&self, out_point: &OutPoint) -> Option<Byte32> {
        self.cells
            .get(out_point)
            .map(|(_, data)| CellOutput::calc_data_hash(data))
    }
}

impl HeaderProvider for MiniContext {
    fn get_header(&self, block_hash: &Byte32) -> Option<HeaderView> {
        self.headers.get(block_hash).cloned()
    }
}

impl ExtensionProvider for MiniContext {
    fn get_block_extension(&self, _hash: &Byte32) -> Option<ckb_types::packed::Bytes> {
        None
    }
}

struct TestSetup {
    context: MiniContext,
    vault_lock: Script,
    vault_dep: CellDep,
    ckb_auth_dep: CellDep,
    owner_key: SecretKey,
    session_key: SecretKey,
}

fn setup(cap: u128, expiry_ms: u64) -> TestSetup {
    let mut context = MiniContext::default();

    let vault_out_point = context.deploy_cell(load_vault_binary());
    let vault_dep = CellDep::new_builder()
        .out_point(vault_out_point.clone())
        .dep_type(DepType::Code)
        .build();
    let ckb_auth_out_point = context.deploy_cell(load_ckb_auth_binary());
    let ckb_auth_dep = CellDep::new_builder()
        .out_point(ckb_auth_out_point)
        .dep_type(DepType::Code)
        .build();

    let secp = Secp256k1::new();
    let owner_key = SecretKey::from_slice(&[0x11; 32]).unwrap();
    let session_key = SecretKey::from_slice(&[0x22; 32]).unwrap();
    let owner_hash = blake160(&PublicKey::from_secret_key(&secp, &owner_key));
    let session_hash = blake160(&PublicKey::from_secret_key(&secp, &session_key));

    // Data2 (VM2) is required for spawn (SYS_SPAWN) to be a recognized
    // syscall - Type-hash scripts don't automatically get the latest VM
    // version (confirmed against ckb-script's own check_vm_version /
    // check_spawn_* tests, which build their caller script with
    // `ScriptHashType::Data2` explicitly, not `Type`).
    let (_, vault_data) = context.cells.get(&vault_out_point).unwrap();
    let vault_code_hash = CellOutput::calc_data_hash(vault_data);
    let args = build_vault_args(owner_hash, session_hash, cap, expiry_ms);
    let vault_lock = Script::new_builder()
        .code_hash(vault_code_hash)
        .hash_type(ScriptHashType::Data2)
        .args(args.pack())
        .build();

    TestSetup {
        context,
        vault_lock,
        vault_dep,
        ckb_auth_dep,
        owner_key,
        session_key,
    }
}

/// Different lock than the vault's own, so capacity sent here counts as
/// "leaving the vault" for the cap check.
fn other_lock() -> Script {
    Script::new_builder()
        .code_hash([0u8; 32].pack())
        .hash_type(ScriptHashType::Data1)
        .args(Bytes::from(vec![0xaa; 20]).pack())
        .build()
}

const INPUT_CAPACITY: u64 = 10_000_000_000_000; // 100,000 CKB, comfortably above every test's cap/expiry amounts

fn run_spend(
    setup: &mut TestSetup,
    path_flag: u8,
    signing_key: &SecretKey,
    output_capacity: u64,
    extra_foreign_output_capacities: &[u64],
    header_timestamp_ms: Option<u64>,
) -> Result<Cycle, ckb_error::Error> {
    let input_out_point = setup.context.create_cell(
        CellOutput::new_builder()
            .capacity(INPUT_CAPACITY)
            .lock(setup.vault_lock.clone())
            .build(),
        Bytes::new(),
    );
    let input = CellInput::new_builder()
        .previous_output(input_out_point)
        .build();

    let output = CellOutput::new_builder()
        .capacity(output_capacity)
        .lock(other_lock())
        .build();

    let mut tx_builder = TransactionBuilder::default()
        .input(input)
        .output(output)
        .output_data(Bytes::new().pack())
        .cell_dep(setup.vault_dep.clone())
        .cell_dep(setup.ckb_auth_dep.clone());

    // Change back to the vault's own lock for whatever isn't sent to
    // `output` above. Lets check_cap's GroupInput-scoped "leaving" equal
    // `output_capacity` exactly (matching this suite's existing pass/fail
    // thresholds) while actually exercising the change-output-exclusion path,
    // instead of leaving the whole INPUT_CAPACITY permanently unaccounted.
    let change_capacity = INPUT_CAPACITY - output_capacity;
    tx_builder = tx_builder
        .output(
            CellOutput::new_builder()
                .capacity(change_capacity)
                .lock(setup.vault_lock.clone())
                .build(),
        )
        .output_data(Bytes::new().pack());

    // Extra foreign-lock outputs that never came from the vault's own input
    // - mimics a co-signing peer's own unrelated change (see
    // session_spend_ignores_unrelated_foreign_output_capacity below). Must
    // NOT count toward check_cap's "leaving" figure.
    for &capacity in extra_foreign_output_capacities {
        tx_builder = tx_builder
            .output(CellOutput::new_builder().capacity(capacity).lock(other_lock()).build())
            .output_data(Bytes::new().pack());
    }

    if let Some(timestamp_ms) = header_timestamp_ms {
        let header = HeaderBuilder::default().timestamp(timestamp_ms).build();
        setup.context.insert_header(header.clone());
        tx_builder = tx_builder.header_dep(header.hash());
    }

    // Placeholder witness (correct length, zero content) to compute the
    // sighash message, matching how the real ckb-auth algorithm zeroes the
    // group's first lock field regardless of its internal content.
    let placeholder_lock_len = build_witness_lock(path_flag, [0u8; 65]).len();
    let unsigned_tx = tx_builder
        .clone()
        .witness(
            WitnessArgs::new_builder()
                .lock(Some(Bytes::from(vec![0u8; placeholder_lock_len])).pack())
                .build()
                .as_bytes()
                .pack(),
        )
        .build();

    let message = sighash_message(&unsigned_tx, placeholder_lock_len);
    let signature = sign_recoverable(message, signing_key);
    let real_lock = build_witness_lock(path_flag, signature);

    let tx = tx_builder
        .witness(
            WitnessArgs::new_builder()
                .lock(Some(real_lock).pack())
                .build()
                .as_bytes()
                .pack(),
        )
        .build();

    setup.context.verify_tx(&tx, MAX_CYCLES)
}

// RESOLVED (2026-07-09): both of these reach real ckb-auth verification.
// They previously failed with `VM Internal Error: InvalidInstruction {
// pc: 0x161c8, instruction: 0x140ab5af }` - that instruction is `lr.d.aq`,
// a RISC-V atomic ("A" extension) op, and `objdump -d` confirmed it lived in
// OUR OWN vault binary (from the `bytes` crate's Arc refcounting, pulled in
// via ckb-std 1.1 -> ckb-types -> bytes 1.12), NOT in ckb-auth. The CKB VM
// never enables ISA_A, so any atomic in a script is un-runnable.
// FIX: compile with
// `RUSTFLAGS="-C target-feature=+zba,+zbb,+zbc,+zbs -C passes=lower-atomic"`
// - the `-C passes=lower-atomic` LLVM pass rewrites atomic ops to
// non-atomic ones at the IR level, before instruction selection, avoiding
// the "Cannot select" backend error that plain `target-feature=-a` hits
// against this dependency stack (ckb-std 1.1 + ckb-auth-rs). See
// docs/RESEARCH.md "vault-script build/toolchain notes" for the full
// debugging trail. See README.md for the corrected build command.
#[test]
fn owner_reclaim_succeeds() {
    let mut setup = setup(1_000_000_000, u64::MAX); // cap/expiry irrelevant on the owner path
    let owner_key = setup.owner_key;
    let result = run_spend(&mut setup, 0, &owner_key, INPUT_CAPACITY - 1_000, &[], None);
    result.expect("owner reclaim should succeed regardless of cap/expiry");
}

#[test]
fn session_spend_under_cap_succeeds() {
    let cap = 1_000_000_000u128; // 10 CKB
    let expiry_ms = 2_000_000_000_000u64; // far future
    let mut setup = setup(cap, expiry_ms);
    let session_key = setup.session_key;
    let result = run_spend(
        &mut setup,
        1,
        &session_key,
        cap as u64 - 1, // under cap
        &[],
        Some(1_000_000_000_000), // well before expiry
    );
    result.expect("session spend under cap and before expiry should succeed");
}

#[test]
fn session_spend_over_cap_fails() {
    let cap = 1_000_000_000u128; // 10 CKB
    let expiry_ms = 2_000_000_000_000u64;
    let mut setup = setup(cap, expiry_ms);
    let session_key = setup.session_key;
    let result = run_spend(
        &mut setup,
        1,
        &session_key,
        cap as u64 + 1_000_000, // over cap
        &[],
        Some(1_000_000_000_000),
    );
    assert!(result.is_err(), "session spend over cap should fail, got {result:?}");
}

#[test]
fn session_spend_after_expiry_fails() {
    let cap = 1_000_000_000u128;
    let expiry_ms = 1_000_000_000_000u64;
    let mut setup = setup(cap, expiry_ms);
    let session_key = setup.session_key;
    let result = run_spend(
        &mut setup,
        1,
        &session_key,
        cap as u64 - 1, // under cap - only expiry should cause the failure
        &[],
        Some(expiry_ms), // header timestamp >= expiry_ms
    );
    assert!(result.is_err(), "session spend after expiry should fail, got {result:?}");
}

/// Confirmed live (docs/RESEARCH.md "vault used as an external funding
/// lock"): Fiber's `submit_signed_funding_tx` rejects any change to the raw
/// transaction beyond witnesses, so a header dep can never be supplied on
/// this path - the only way check_not_expired ever runs in practice today.
/// A missing header dep must be treated as "can't check" rather than a hard
/// failure, or the vault would be permanently unusable as a funding lock.
/// Cap enforcement alone still bounds the spend.
#[test]
fn session_spend_with_no_header_dep_succeeds_under_cap() {
    let cap = 1_000_000_000u128;
    let expiry_ms = 1_000_000_000_000u64; // already "expired" by wall-clock terms - shouldn't matter
    let mut setup = setup(cap, expiry_ms);
    let session_key = setup.session_key;
    let result = run_spend(
        &mut setup,
        1,
        &session_key,
        cap as u64 - 1, // under cap
        &[],
        None, // no header dep at all
    );
    result.expect("session spend under cap with no header dep should succeed (expiry unchecked)");
}

/// Confirmed live (docs/RESEARCH.md "vault used as an external funding
/// lock"): Fiber's external-funding flow always bundles a co-signing peer's
/// own unrelated output (its own change) into the same transaction. The old
/// check_cap summed ALL foreign-lock output capacity as "leaving the vault",
/// which wrongly counted that unrelated capacity too - observed live as a
/// spurious CapExceeded (a peer's own ~8000 CKB change counted against a 300
/// CKB cap). The fixed, GroupInput-scoped check_cap must ignore output
/// capacity that never came from the vault's own input, regardless of how
/// large it is.
#[test]
fn session_spend_ignores_unrelated_foreign_output_capacity() {
    let cap = 1_000_000_000u128; // 10 CKB
    let expiry_ms = 2_000_000_000_000u64;
    let mut setup = setup(cap, expiry_ms);
    let session_key = setup.session_key;

    let peer_output_capacity = 100_000 * 100_000_000u64; // 100,000 CKB - dwarfs cap, would have failed under the old logic
    let result = run_spend(
        &mut setup,
        1,
        &session_key,
        cap as u64 - 1, // vault's own leaving, under cap
        &[peer_output_capacity],
        Some(1_000_000_000_000),
    );
    result.expect(
        "session spend under the vault's own cap should succeed even with a large unrelated foreign output present",
    );
}
