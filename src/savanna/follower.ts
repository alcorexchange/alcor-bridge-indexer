/**
 * Following one Savanna chain for a `savannalc` on another: what both Vaulta
 * relayers share, and what `/v1/proofs` builds a Vaulta release with when
 * nobody relays it.
 *
 * vaulta-out follows Telos for the light client on Vaulta, vaulta-in follows
 * Vaulta for the light client on Telos; the indexer loads only the stretch
 * around one burn. What the follower keeps is what a `submitroot` needs and
 * nothing else:
 *
 *   window      finality data of recent blocks: their digest fields, and who
 *               claims whom (a block's certificate is in the block claiming it,
 *               and makes final the block it claims itself: the root is that one's)
 *   policies    every finalizer policy by generation, with its keys
 *   tracker     the last pending policy's digest and start slot, level 2 of
 *               every digest
 */

import type { FollowedChain } from '../chains/savanna.ts';
import { antelopeRpc, getTableRows, type RpcEndpoints } from '../net/antelope.ts';
import { timestampToSlot } from '../proof/pack.ts';
import { finalityDigest, PolicyTracker } from './finality.ts';
import type { Frontier } from './frontier.ts';
import { BeforeRetention, findPolicyPublication, findPublicationAfter } from './policyChain.ts';
import {
  packFinalizerPolicy, policyDigest, unpackFinalizerPolicy, type FinalizerPolicy,
} from './policyDiff.ts';
import { isStrongQc, parseQcExtension, verifyQc, QC_EXTENSION_ID, type Qc } from './qc.ts';
import { activePolicyFromRpc, savannaLcSubmitRoot, type SubmitRootData } from './savannaLc.ts';
import { fetchFinalityData, fetchFinalityRange, fetchStatus, type FinalityData } from './ship.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

export type CertifiedRoot = {
  /** The block the root is as of, the one the claimed block claims: savannalc's row number. */
  asOf: number;
  root: string;
  transition: boolean;
  data: SubmitRootData;
};

/** A policy the light client has to be moved to, and the block that published it. */
export type PolicyStep = { block: number; generation: number };

export class SavannaFollower {
  readonly chain: FollowedChain;
  readonly ship: string;
  readonly window = new Map<number, FinalityData>();
  readonly policies = new Map<number, FinalizerPolicy>();
  private readonly tracker = new PolicyTracker();
  private readonly publishedAt = new Map<number, number>();
  /** The publication block each generation's level-2 inputs were last taken from. */
  private readonly learnedAt = new Map<number, number>();
  /**
   * The newest final block. Roots and certificates are taken only at or under
   * it: a reversible block can be forked out between being read here and being
   * checked on the far chain, and its digest then belongs to no block anyone
   * signed. An irreversible-only stream leaves it unbounded.
   */
  final = Number.POSITIVE_INFINITY;

  constructor(chain: FollowedChain, ship: string) {
    this.chain = chain;
    this.ship = ship;
  }

  /**
   * Learn the policies in force at `block` before streaming from it.
   *
   * The checkpoint first: its digests and start slots (level 2), and its
   * policies in full where it carries them. What it lacks comes from the block
   * that published the policy, while state-history still holds it; and only
   * then from `get_finalizer_info`, which serves the active generation alone and
   * is taken only when that is the generation wanted and its digest is the one
   * on file. A policy change after the checkpoint therefore costs nothing: the
   * keys were already written down.
   */
  async seed(block: number, checkpoint?: Frontier): Promise<FinalityData> {
    const fd = (await fetchFinalityData(this.ship, block)).finality_data;
    if (!fd) throw new Error(`block ${block}: state-history has no finality data for it`);
    this.tracker.restore(checkpoint?.policies ?? []);
    for (const p of checkpoint?.finalizer_policies ?? []) {
      this.learn(unpackFinalizerPolicy(Buffer.from(p.packed, 'hex')), 'the checkpoint');
    }
    for (const g of new Set([fd.active_finalizer_policy_generation, fd.last_pending_finalizer_policy_generation])) {
      if (this.tracker.known(g) && this.policies.has(g)) continue;
      if (await this.fromPublication(g)) continue;
      if (!this.tracker.known(g)) {
        throw new Error(
          `policy ${g} was published before state-history begins and the checkpoint has no ` +
            `digest for it; start from a newer checkpoint`,
        );
      }
      const rpc = await activePolicyFromRpc(this.chain);
      if (rpc.generation !== g) {
        throw new Error(
          `the keys of policy ${g} are in no checkpoint, its publication is older than ` +
            `state-history, and get_finalizer_info serves ${rpc.generation}: start from a ` +
            `checkpoint that carries them, or re-bootstrap the light client`,
        );
      }
      this.learn(rpc, 'get_finalizer_info');
    }
    return fd;
  }

  /** Keep a policy, refusing one whose digest is not the one on file for its generation. */
  private learn(p: FinalizerPolicy, source: string): void {
    if (this.tracker.known(p.generation) && policyDigest(p) !== this.tracker.lastPending(p.generation).digest) {
      throw new Error(
        `policy ${p.generation} from ${source} hashes to ${policyDigest(p)}, not to the ` +
          `${this.tracker.lastPending(p.generation).digest} on file`,
      );
    }
    this.policies.set(p.generation, p);
  }

  /** Keys and level-2 inputs from the block that published `generation`. False when state-history no longer has it. */
  private async fromPublication(generation: number): Promise<boolean> {
    const lib = (await fetchStatus(this.ship)).lib;
    try {
      const pub = await findPolicyPublication(this.ship, lib, generation);
      const header = await antelopeRpc(this.chain, '/v1/chain/get_block', { block_num_or_id: pub.block });
      this.policies.set(generation, pub.policy);
      this.tracker.seed(generation, policyDigest(pub.policy), timestampToSlot(this.chain, header.timestamp));
      this.learnedAt.set(generation, pub.block);
      return true;
    } catch (e) {
      if (e instanceof BeforeRetention) return false;
      throw e;
    }
  }

  /** Record a streamed block. Returns the policy it publishes, if any. */
  observe(num: number, fd: FinalityData): FinalizerPolicy | undefined {
    this.window.set(num, fd);
    const p = fd.pending_finalizer_policy;
    if (!p) return undefined;
    this.policies.set(p.generation, p);
    this.publishedAt.set(p.generation, num);
    return p;
  }

  /** Forget everything from `from` on: a fork is about to resend those blocks from another branch. */
  rewind(from: number): void {
    for (const n of [...this.window.keys()]) if (n >= from) this.window.delete(n);
    for (const [g, n] of [...this.publishedAt]) if (n >= from) this.publishedAt.delete(g);
  }

  /** Read a past stretch into the window: a publication the stream never saw, and the blocks that prove it. */
  async load(from: number, to: number): Promise<void> {
    for (const b of await fetchFinalityRange(this.ship, from, to)) {
      if (b.finality_data) this.observe(b.this_block.block_num, b.finality_data);
    }
  }

  /** Forget blocks below `from`. */
  prune(from: number): void {
    for (const n of this.window.keys()) if (n < from) this.window.delete(n);
  }

  /** The newest final block in the window, if any. */
  newest(): number | undefined {
    let best: number | undefined;
    for (const n of this.window.keys()) if (n <= this.final && (best === undefined || n > best)) best = n;
    return best;
  }

  /** The policies a checkpoint at `block` needs in full: the one signing there, and any newer. */
  policiesFrom(block: number): { generation: number; packed: string }[] {
    const from = this.window.get(block)?.active_finalizer_policy_generation ?? 0;
    return [...this.policies.values()]
      .filter((p) => p.generation >= from)
      .sort((a, b) => a.generation - b.generation)
      .map((p) => ({ generation: p.generation, packed: hex(packFinalizerPolicy(p)) }));
  }

  /** The first final streamed block whose certificate claims `n`. */
  claimer(n: number): number | undefined {
    let best: number | undefined;
    for (const [m, fd] of this.window) {
      if (m > n && m <= this.final && fd.latest_qc_claim_block_num === n && (best === undefined || m < best)) best = m;
    }
    return best;
  }

  private async lastPendingOf(generation: number) {
    const block = this.publishedAt.get(generation);
    // Re-read whenever the publication moved: a fork can publish the same
    // generation again on another block, with another start slot.
    if (block !== undefined && this.learnedAt.get(generation) !== block) {
      const header = await antelopeRpc(this.chain, '/v1/chain/get_block', { block_num_or_id: block });
      const policy = this.policies.get(generation)!;
      this.tracker.seed(generation, policyDigest(policy), timestampToSlot(this.chain, header.timestamp));
      this.learnedAt.set(generation, block);
    }
    if (!this.tracker.known(generation)) throw new Error(`policy ${generation} was published before this stream began`);
    return this.tracker.lastPending(generation);
  }

  private async policyOf(generation: number): Promise<FinalizerPolicy> {
    if (!this.policies.has(generation) && !(await this.fromPublication(generation))) {
      throw new Error(`the keys of policy ${generation} are not known here and state-history no longer has its publication`);
    }
    return this.policies.get(generation)!;
  }

  /** The QC a block carries, from its block extensions (block logs keep them). */
  private async qcIn(block: number): Promise<Qc | undefined> {
    const raw = await antelopeRpc(this.chain, '/v1/chain/get_raw_block', { block_num_or_id: block });
    const ext = ((raw.block_extensions ?? []) as [number, string][]).find(([id]) => id === QC_EXTENSION_ID);
    return ext ? parseQcExtension(Uint8Array.from(Buffer.from(ext[1], 'hex'))) : undefined;
  }

  /**
   * `submitroot` with the certificate over block `s`, for the root of the block
   * `s` claims, checked here first: digest rebuilt and equal to the one the
   * claiming block says was signed, certificate verified. Undefined when `s` has
   * no strong certificate among final blocks yet, when the block it claims is not
   * in the window, or when `s` is a transition block savannalc would refuse.
   */
  async certifiedRoot(s: number): Promise<CertifiedRoot | undefined> {
    const fd = this.window.get(s);
    const c = this.claimer(s);
    if (!fd || c === undefined || s > this.final) return undefined;
    const r = fd.latest_qc_claim_block_num;
    const fdR = this.window.get(r);
    if (!fdR) return undefined;

    const transition = fd.active_finalizer_policy_generation !== fd.last_pending_finalizer_policy_generation;
    const lastPending = await this.lastPendingOf(fd.last_pending_finalizer_policy_generation);
    // A strong certificate on this digest makes final the block it CLAIMS. The
    // pending policy is final only once that reaches the block that published
    // it, and savannalc follows it no sooner ("pending policy not final yet").
    if (transition && fd.latest_qc_claim_timestamp < lastPending.startSlot) return undefined;

    const qc = await this.qcIn(c);
    if (!qc || !isStrongQc(qc)) return undefined;

    const [header, claimedHeader] = await Promise.all(
      [s, r].map((n) => antelopeRpc(this.chain, '/v1/chain/get_block', { block_num_or_id: n })),
    );
    const slot = timestampToSlot(this.chain, header.timestamp);
    const root: string = claimedHeader.action_mroot; // the finality root as of the block r claims
    const signing = await this.policyOf(fd.active_finalizer_policy_generation);
    const pending = transition ? await this.policyOf(fd.last_pending_finalizer_policy_generation) : undefined;

    const signed = { finalityData: fd, finalityMroot: header.action_mroot, timestamp: slot, lastPending };
    const claimed = {
      finalityData: fdR,
      finalityMroot: root,
      timestamp: fd.latest_qc_claim_timestamp,
      lastPending: await this.lastPendingOf(fdR.last_pending_finalizer_policy_generation),
    };
    const digest = finalityDigest(this.chain, {
      ...signed, lastPendingPolicyDigest: lastPending.digest, lastPendingPolicyStartSlot: lastPending.startSlot,
    });
    if (digest !== this.window.get(c)!.latest_qc_claim_finality_digest) {
      throw new Error(`block ${s}: rebuilt digest ${digest} is not the one block ${c} says was signed`);
    }
    const check = verifyQc(qc, signing, pending, Buffer.from(digest, 'hex'));
    if (!check.ok) throw new Error(`block ${s}: certificate does not verify locally: ${check.reason}`);

    return {
      asOf: fdR.latest_qc_claim_block_num,
      root,
      transition,
      data: savannaLcSubmitRoot(this.chain, signed, claimed, qc, signing, pending),
    };
  }

  /**
   * The root to prove an action in `block` against: from the first final block
   * after `after` (by default `block` itself), signed strongly by the generation
   * the light client holds, that claims a block whose root covers `block`.
   * Undefined until the stream has reached one.
   *
   * An `after` far past `block` proves an old action into a recent root — the
   * tree branch is longer, the root is one the window still has.
   */
  async rootCovering(block: number, held: number, after = block): Promise<CertifiedRoot | undefined> {
    for (let s = after + 1; this.window.has(s) && s <= this.final; s++) {
      const fd = this.window.get(s)!;
      if (fd.active_finalizer_policy_generation !== held) continue;
      const claimed = this.window.get(fd.latest_qc_claim_block_num);
      if (!claimed || claimed.latest_qc_claim_block_num < block) continue;
      const root = await this.certifiedRoot(s);
      if (root) return root;
    }
    return undefined;
  }

  /**
   * The transition root that moves a light client holding `held` to the policy
   * published at `block`: a strongly certified block in the stretch where the
   * old policy still signs, the new one is pending, and the certificate's claim
   * reaches the publication. On Telos that is exactly one block, the one after
   * the publication.
   *
   * Undefined until the window has passed the switch to the new policy; an
   * error once it has and no block qualified — then only `setpolicy` can move
   * the light client on.
   */
  async transitionRoot(block: number, held: number): Promise<CertifiedRoot | undefined> {
    let switched: number | undefined;
    for (let t = block; this.window.has(t) && t <= this.final; t++) {
      if (this.window.get(t)!.active_finalizer_policy_generation !== held) { switched = t; break; }
    }
    // The last candidate's certificate is a block or two past the switch.
    if (switched === undefined || !this.window.has(switched + 4) || switched + 4 > this.final) return undefined;
    for (let t = block; t < switched; t++) {
      const s = await this.certifiedRoot(t);
      if (s?.transition) return s;
    }
    throw new Error(
      `no strongly certified block in ${block}..${switched - 1} hands policy ${held} over: ` +
        `the light client can only be moved on by setpolicy (scripts/savanna-root.ts --bootstrap)`,
    );
  }

  /**
   * The policies a light client holding `held` still has to be moved through,
   * up to `target`, oldest first — each with its stretch of blocks loaded so its
   * transition root can be built.
   *
   * For a client that fell behind while nothing watched: a publication the
   * stream itself saw is queued as it streams past. One older than state-history
   * throws `BeforeRetention`; nothing but `setpolicy` reaches past that.
   */
  async policiesAfter(held: number, target: number): Promise<PolicyStep[]> {
    const lib = (await fetchStatus(this.ship)).lib;
    const steps: PolicyStep[] = [];
    for (let g = held; g < target; ) {
      const pub = await findPublicationAfter(this.ship, lib, g);
      await this.load(pub.block - 1, pub.block + 12);
      steps.push({ block: pub.block, generation: pub.policy.generation });
      g = pub.policy.generation;
    }
    return steps;
  }
}

/** What a `savannalc` holds: its current generation, and whether a root row exists. */
export async function lightClientGeneration(rpc: RpcEndpoints, account: string): Promise<number> {
  const rows = await getTableRows(rpc, { code: account, scope: account, table: 'policy' });
  if (!rows.length) throw new Error(`${account} is not bootstrapped; run setpolicy (scripts/savanna-root.ts --bootstrap)`);
  return rows[0].generation;
}

export async function lightClientHasRoot(rpc: RpcEndpoints, account: string, block: number): Promise<boolean> {
  const page = await antelopeRpc(rpc, '/v1/chain/get_table_rows', {
    json: true, code: account, scope: account, table: 'blocks', lower_bound: String(block), limit: 1,
  });
  return page.rows.length > 0 && Number(page.rows[0].block_num) === block;
}

/** `submitroot` as a push action. */
export const submitRootAction = (lightClient: string, payer: string, s: CertifiedRoot) => ({
  account: lightClient,
  name: 'submitroot',
  actor: payer,
  data: { payer, f: s.data.finality, claimed: s.data.claimed, active: s.data.active, pending: s.data.pending },
});
