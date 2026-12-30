/**
 * Assembling the frozen artifact for one withdrawal.
 *
 * Two callers need this and must not each have a copy: the script that proves a
 * withdrawal by hand, which replays the chain to reach the burn block, and the
 * indexer, which is already standing on it. The proof machinery is identical; the
 * only difference is where the tree came from.
 *
 * ## The four blocks it turns on
 *
 *   burn  the `wdlog` is here, and its leaf carries the block's action_mroot
 *   R     the first block whose certificate claims `burn` — or, when none ever
 *         does, a block after it. The root it carries is the tree root as of
 *         that claim, which holds the burn's leaf; that is the root to submit
 *   S     the first block claiming R that is itself certified. Its digest commits
 *         to R's, so a certificate over S makes R final, and R's root with it
 *   C     the first block whose certificate claims S: it holds the signature
 *
 * They are almost always `burn + 1`, `+ 2` and `+ 3`, so the artifact is complete
 * a second or two after the burn — not after some batching window.
 *
 * ## Why freezing is worth it at all
 *
 * `TelosLightClient.trustedRoots` only ever accumulates, so a root accepted today
 * is still accepted in a year and an artifact built against it never expires. The
 * perishable half is the input, not the output: `submitRoot` needs the full
 * `finality_data` of R and S, and a node keeps that for days. Freeze inside the window
 * or the withdrawal can only be proved from the public archive.
 */

import type { SavannaChain } from '../chains/savanna.ts';
import type { IncrementalTree } from '../proof/merkle.ts';
import type { ShipBlock } from './ship.ts';
import type { ActionTrace } from './traces.ts';
import { slotAndDigest, type PolicyTracker } from './finality.ts';
import type { FinalizerPolicy } from './policyDiff.ts';
import { timestampToSlot } from '../proof/pack.ts';
import { parseQcExtension, QC_EXTENSION_ID } from './qc.ts';
import { buildReleaseProof, submitRootArgs, type ReleaseProof, type SubmitRootArgs } from './withdrawalProof.ts';

export type WithdrawalArtifact = {
  burnBlock: number;
  /** R: the claimed block, whose root becomes trusted. */
  rootBlock: number;
  /** S: the block the certificate signs. */
  signedBlock: number;
  /** C: the block that carries the certificate. */
  certificateBlock: number;
  /** Makes the root trusted on Ethereum. Measured 2,395,047 gas at 21 signers. */
  submitRoot: SubmitRootArgs;
  /** The vault the withdrawal names, and so the only one whose releaser accepts it. */
  vault: string;
  /** Folds this withdrawal into that root. Hashes only, ~135k gas. */
  release: ReleaseProof;
};

/**
 * R, S and C for a burn. `asOf` is the block R claims: R's root is the tree as of
 * it, and S's own root the tree as of R.
 */
export type RootBlocks = { rBlock: number; sBlock: number; cBlock: number; asOf: number };

/** Blocks past a burn read to find them: three, and a few blocks nobody claims. */
export const ROOT_WINDOW = 13;

/**
 * Find R, S and C in a window of blocks around the burn.
 *
 * All are found by who *claims* whom rather than by adding one and two: a block
 * that no certificate claims shifts them, and a proof built on the assumption
 * that R is `burn + 1` would then submit a root taken as of the wrong block.
 *
 * R is the first block claiming the burn, or a block after it, that a
 * certified block claims. Every block claiming the burn carries the same root, but the
 * finalizers may never certify the first of them: on Telos 494039093 claimed
 * the burn in 494039092, no block ever claimed 494039093, and 494039094 — same
 * claim, same root — was the one signed. And the burn itself may be the block
 * nobody claims (Telos 499627785, withdrawal 1275): claims only move forward, so
 * once one passes the burn none will ever name it, and R is the first block
 * claiming past it — its root, as of a later block, holds the burn's leaf all
 * the same.
 */
export function locateRootBlocks(window: ShipBlock[], burn: number): RootBlocks {
  const claimOf = (n: number) =>
    window.find((b) => b.this_block.block_num === n)?.finality_data?.latest_qc_claim_block_num;
  const numbers = window.map((b) => b.this_block.block_num).sort((a, b) => a - b);
  const claimersOf = (n: number) => numbers.filter((m) => m > n && claimOf(m) === n);

  const candidates = numbers.filter((n) => n > burn && (claimOf(n) ?? -1) >= burn);
  if (!candidates.length) {
    throw new Error(`nothing in the window around ${burn} carries a certificate claiming it or a block after it`);
  }
  for (const rBlock of candidates) {
    for (const sBlock of claimersOf(rBlock)) {
      const [cBlock] = claimersOf(sBlock);
      if (cBlock !== undefined) return { rBlock, sBlock, cBlock, asOf: claimOf(rBlock)! };
    }
  }
  throw new Error(
    `nothing in the window certifies a block claiming any of ${candidates.join(', ')}, so no root covering ${burn} is final so far`,
  );
}

/** The certificate that makes R's root trusted, for blocks `locateRootBlocks` found in `window`. */
export async function certifyRoot(
  input: Pick<AssembleInput, 'chain' | 'window' | 'rootAt' | 'tracker' | 'policyFor' | 'rawBlock'>,
  { rBlock, sBlock, cBlock, asOf }: RootBlocks,
): Promise<SubmitRootArgs> {
  const { chain, tracker } = input;
  const finalityOf = (n: number) => {
    const fd = input.window.find((b) => b.this_block.block_num === n)?.finality_data;
    if (!fd) throw new Error(`no finality data for block ${n}`);
    return fd;
  };
  const fdR = finalityOf(rBlock);
  const fdS = finalityOf(sBlock);

  const raw = await input.rawBlock(cBlock);
  const ext = ((raw.block_extensions ?? []) as [number, string][]).find(
    ([id]) => id === QC_EXTENSION_ID,
  );
  if (!ext) throw new Error(`block ${cBlock} carries no quorum certificate`);

  // The policy that actually signed, which the certificate's bitset indexes —
  // not necessarily the one the light client happens to hold.
  const signing = await input.policyFor(fdS.active_finalizer_policy_generation, sBlock);
  // On a transition block the pending policy signs too, and its half is proved
  // against its own keys.
  const pendingGeneration = fdS.last_pending_finalizer_policy_generation;
  const pending =
    pendingGeneration !== fdS.active_finalizer_policy_generation
      ? await input.policyFor(pendingGeneration, sBlock)
      : undefined;

  // Each block's slot is reported by the block claiming it.
  return submitRootArgs(
    chain,
    {
      finalityData: fdS,
      finalityMroot: input.rootAt(rBlock),
      timestamp: finalityOf(cBlock).latest_qc_claim_timestamp,
      lastPending: tracker.lastPending(pendingGeneration),
    },
    {
      finalityData: fdR,
      finalityMroot: input.rootAt(asOf),
      timestamp: fdS.latest_qc_claim_timestamp,
      lastPending: tracker.lastPending(fdR.last_pending_finalizer_policy_generation),
    },
    parseQcExtension(Uint8Array.from(Buffer.from(ext[1], 'hex'))),
    signing,
    pending,
  );
}

export type AssembleInput = {
  chain: SavannaChain;
  /** The account whose `wdlog` is being proved. */
  bridgeAccount: string;
  burn: number;
  /** Blocks covering at least `burn - 1` through C, with finality data. */
  window: ShipBlock[];
  /** Action traces of the burn block, already decoded. */
  traces: ActionTrace[];
  /**
   * A tree holding every leaf through the block R's certificate claims.
   *
   * The tree must be one that appended those leaves itself: the branch is made
   * of interior nodes, and a tree rebuilt from a frontier has none of them.
   */
  tree: IncrementalTree;
  /**
   * The tree root as of a block. Asked for the block R claims, for R itself
   * (S's own root, part of what is signed) and, for a burn no certificate
   * claims, the one the burn's own claims.
   */
  rootAt: (block: number) => string;
  /** Knows the last-pending policy digest and start slot for R's generation. */
  tracker: PolicyTracker;
  /**
   * The full policy for a generation — the one whose keys a QC bitset indexes.
   * Asked for the active generation always, and for the pending one on a
   * transition block.
   */
  policyFor: (generation: number, atBlock: number) => Promise<FinalizerPolicy>;
  /** `get_raw_block`, for the quorum certificate in C's block extensions. */
  rawBlock: (blockNum: number) => Promise<any>;
  /** Which `wdlog` of the block to prove, when it carries more than one. */
  wdlogOrdinal?: number;
};

export async function assembleWithdrawalArtifact(
  input: AssembleInput,
): Promise<WithdrawalArtifact> {
  const { chain, burn, window, tree, tracker } = input;
  const blocks = locateRootBlocks(window, burn);

  const at = new Map(window.map((b) => [b.this_block.block_num, b]));

  // Slots and digests come from whichever block claims the one in question.
  // A block no certificate claims has neither reported; its slot then comes
  // from its own header, and the burn's digest is computed.
  const carrierOf = (n: number) =>
    window.find((b) => b.finality_data?.latest_qc_claim_block_num === n)?.finality_data;
  const headerSlot = async (n: number) => timestampToSlot(chain, (await input.rawBlock(n)).timestamp);
  const slotOf = async (n: number) => carrierOf(n)?.latest_qc_claim_timestamp ?? (await headerSlot(n));

  const fdBurn = at.get(burn)?.finality_data;
  if (!fdBurn) throw new Error(`no finality data for the burn block ${burn}`);
  const own = await slotAndDigest(chain, {
    finalityData: fdBurn,
    carrier: carrierOf(burn),
    headerSlot: () => headerSlot(burn),
    rootAt: input.rootAt,
    lastPending: (g) => tracker.lastPending(g),
  });
  const root = input.rootAt(blocks.asOf);

  const { vault, proof: release } = buildReleaseProof({
    chain,
    traces: input.traces,
    bridgeAccount: input.bridgeAccount,
    block: { number: burn, timestamp: own.slot, parentTimestamp: await slotOf(burn - 1) },
    finalityData: fdBurn,
    finalityDigest: own.digest,
    tree,
    rootHex: root,
    ...(input.wdlogOrdinal !== undefined ? { wdlogOrdinal: input.wdlogOrdinal } : {}),
  });

  return {
    burnBlock: burn,
    rootBlock: blocks.rBlock,
    signedBlock: blocks.sBlock,
    certificateBlock: blocks.cBlock,
    submitRoot: await certifyRoot(input, blocks),
    vault,
    release,
  };
}

/** JSON with bigints written as decimal strings, which is how the args travel. */
export const artifactToJson = (a: WithdrawalArtifact, indent = 1): string =>
  JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), indent);
