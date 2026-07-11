/**
 * Fiber JSON-RPC calls for channel lifecycle (open/submit/list) - confirmed
 * shapes, see docs/RESEARCH.md "open_channel_with_external_funding + custom
 * lock script" (Phase 2) for how these were verified live against testnet.
 */
import { callRpc } from "@fikey/queue";

export interface JsonScript {
  code_hash: string;
  hash_type: string;
  args: string;
}

export interface JsonCellDep {
  out_point: { tx_hash: string; index: string };
  dep_type: "code" | "dep_group";
}

/** Opaque CKB JSON-RPC transaction blob - passed through mostly unchanged except witnesses, which vault.ts fills in. */
export type JsonTransaction = Record<string, unknown> & { witnesses: string[] };

export interface OpenChannelWithExternalFundingParams {
  pubkey: string;
  funding_amount: string;
  public: boolean;
  shutdown_script: JsonScript;
  funding_lock_script: JsonScript;
  funding_lock_script_cell_deps?: JsonCellDep[];
  /**
   * Overrides Fiber's own fee estimate. Needed for the vault's custom lock:
   * its witness (path flag + signature) is 1 byte larger than a standard
   * secp256k1 witness, which Fiber's default estimate doesn't account for -
   * observed live as a mempool rejection short by exactly 1 shannon
   * ("PoolRejectedTransactionByMinFeeRate"). See docs/RESEARCH.md.
   */
  funding_fee_rate?: string;
}

export interface OpenChannelWithExternalFundingResult {
  channel_id: string;
  unsigned_funding_tx: JsonTransaction;
}

export async function openChannelWithExternalFunding(
  nodeUrl: string,
  params: OpenChannelWithExternalFundingParams,
): Promise<OpenChannelWithExternalFundingResult> {
  return callRpc<OpenChannelWithExternalFundingResult>(nodeUrl, "open_channel_with_external_funding", [params]);
}

export interface SubmitSignedFundingTxResult {
  channel_id: string;
  funding_tx_hash: string;
}

export async function submitSignedFundingTx(
  nodeUrl: string,
  channelId: string,
  signedFundingTx: JsonTransaction,
): Promise<SubmitSignedFundingTxResult> {
  return callRpc<SubmitSignedFundingTxResult>(nodeUrl, "submit_signed_funding_tx", [
    { channel_id: channelId, signed_funding_tx: signedFundingTx },
  ]);
}

export interface ChannelInfo {
  channel_id: string;
  state: { state_name: string };
}

export async function listChannels(
  nodeUrl: string,
  peerPubkey: string,
  includeClosed = false,
): Promise<ChannelInfo[]> {
  const result = await callRpc<{ channels: ChannelInfo[] }>(nodeUrl, "list_channels", [
    includeClosed ? { pubkey: peerPubkey, include_closed: true } : { pubkey: peerPubkey },
  ]);
  return result.channels;
}

export interface ShutdownChannelParams {
  channel_id: string;
  /**
   * Where the channel balance settles on close. Per fnn's own field docs
   * (fiber-json-types/src/channel.rs ShutdownChannelParams), only
   * secp256k1_blake160_sighash_all is supported "for now"; required
   * (along with fee_rate) unless force is true.
   */
  close_script?: JsonScript;
  fee_rate?: string;
  force?: boolean;
}

/** Returns unit on the wire (null result) - completion is tracked by polling channel state. */
export async function shutdownChannel(nodeUrl: string, params: ShutdownChannelParams): Promise<void> {
  await callRpc<null>(nodeUrl, "shutdown_channel", [params]);
}

/**
 * Clears a stuck/incomplete channel attempt on ONE node. Field finding (see
 * docs/RESEARCH.md "Vault as external funding lock", operational learnings):
 * an abandoned open reserves the designated funding lock's cells on BOTH
 * nodes independently - later opens from the same vault fail with "capacity
 * not enough" even though get_live_cell says live - so call this on the
 * initiator AND (if reachable) the peer. Peer-side stuck attempts eventually
 * self-clean via fnn's "Abort funding on timeout", but that takes minutes.
 *
 * Confirmed live 2026-07-11 against two testnet fnn nodes (fnn source:
 * channel module, `AbandonChannelParams { channel_id }`; "only channels not
 * in Ready or Closed state can be abandoned"): a NegotiatingFunding stuck
 * open moved to Closed on BOTH nodes, and a second open with the SAME
 * funding lock succeeded immediately after - the reservation is released.
 * See docs/RESEARCH.md "Session durability & recovery".
 */
export async function abandonChannel(nodeUrl: string, channelId: string): Promise<void> {
  await callRpc<null>(nodeUrl, "abandon_channel", [{ channel_id: channelId }]);
}
