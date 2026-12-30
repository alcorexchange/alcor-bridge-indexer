/**
 * Arguments for `savannalc` (contracts/savanna/savannalc.cpp), the Antelope
 * light client that takes another Savanna chain's roots.
 *
 * The finality fields are `submitRootArgs`'s, so the digest components are
 * derived in exactly one place for both kinds of light client; only the shape
 * differs. Antelope wants the signature in its own 192-byte affine form, which is
 * what the block extension already carries, so no conversion happens at all.
 */

import { antelopeRpc, type RpcEndpoints } from '../net/antelope.ts';
import type { SlotEpoch } from '../proof/pack.ts';
import { decodeBlsPublicKeyRaw } from './encoding.ts';
import { packFinalizerPolicy, type FinalizerPolicy } from './policyDiff.ts';
import type { Qc, QcSig } from './qc.ts';
import { submitRootArgs, type DigestBlock, type FinalityInputs } from './withdrawalProof.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bare = (s: string) => s.replace(/^0x/, '');

export type QcHalf = { bits: string; sig: string };

/** The contract's `finality_inputs`. */
export type FinalityRow = {
  major_version: number;
  minor_version: number;
  active_generation: number;
  last_pending_generation: number;
  finality_mroot: string;
  last_pending_policy_digest: string;
  last_pending_policy_start: number;
  reversible_blocks_mroot: string;
  qc_claim_block_num: number;
  qc_claim_finality_digest: string;
  qc_claim_timestamp: number;
  timestamp: number;
  base_digest: string;
};

const finalityRow = (f: FinalityInputs): FinalityRow => ({
  major_version: f.majorVersion,
  minor_version: f.minorVersion,
  active_generation: f.activeGeneration,
  last_pending_generation: f.lastPendingGeneration,
  finality_mroot: bare(f.finalityMroot),
  last_pending_policy_digest: bare(f.lastPendingPolicyDigest),
  last_pending_policy_start: f.lastPendingPolicyStart,
  reversible_blocks_mroot: bare(f.reversibleBlocksMroot),
  qc_claim_block_num: f.qcClaimBlockNum,
  qc_claim_finality_digest: bare(f.qcClaimFinalityDigest),
  qc_claim_timestamp: f.qcClaimTimestamp,
  timestamp: f.timestamp,
  base_digest: bare(f.baseDigest),
});

export type SubmitRootData = {
  /** The block the certificate signs. */
  finality: FinalityRow;
  /** The block it claims, whose root the contract stores. */
  claimed: FinalityRow;
  active: QcHalf;
  pending: { policy: string; qc: QcHalf } | null;
};

function strongHalf(sig: QcSig, which: string): QcHalf {
  if (!sig.strongVotes || sig.weakVotes) {
    throw new Error(`only a strong quorum certificate finalizes a root (${which} half)`);
  }
  return { bits: hex(sig.strongVotes.bytes), sig: hex(sig.sig) };
}

/** `submitroot`'s `f`, `claimed`, `active` and `pending`: the certificate over `signed`, for the root of `claimed`. */
export function savannaLcSubmitRoot(
  chain: SlotEpoch,
  signed: DigestBlock,
  claimed: DigestBlock,
  qc: Qc,
  activePolicy: FinalizerPolicy,
  pendingPolicy?: FinalizerPolicy,
): SubmitRootData {
  // Validates the halves against the block (transition or not) as a side effect.
  const args = submitRootArgs(chain, signed, claimed, qc, activePolicy, pendingPolicy);
  return {
    finality: finalityRow(args.finality),
    claimed: finalityRow(args.claimed),
    active: strongHalf(qc.activePolicySig, 'active'),
    pending: pendingPolicy && qc.pendingPolicySig
      ? { policy: hex(packFinalizerPolicy(pendingPolicy)), qc: strongHalf(qc.pendingPolicySig, 'pending') }
      : null,
  };
}

/**
 * The chain's active finalizer policy, from `get_finalizer_info`.
 *
 * For bootstrapping where state-history does not reach back to the block that
 * published the policy. The packing is the chain's own only if every field is —
 * description included — so the result is worth nothing until a digest the
 * finalizers signed confirms it.
 */
export async function activePolicyFromRpc(chain: RpcEndpoints): Promise<FinalizerPolicy> {
  const info = await antelopeRpc(chain, '/v1/chain/get_finalizer_info', {});
  const p = info.active_finalizer_policy;
  return {
    generation: p.generation,
    threshold: BigInt(p.threshold),
    finalizers: p.finalizers.map((f: { description: string; weight: number; public_key: string }) => ({
      description: f.description,
      weight: BigInt(f.weight),
      publicKey: decodeBlsPublicKeyRaw(f.public_key),
    })),
  };
}
