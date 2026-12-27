/**
 * Which Telos root a withdrawal settles against on TON or NEAR.
 *
 * A withdrawal's artifact is frozen against its own root, with the certificate
 * that makes it trusted. On both vaults that certificate is checked against the
 * policy the vault holds now (Vault.tolk `verifyHeld`, contracts/near client.rs
 * `verify_held`): once Telos has moved on and the vault with it, a certificate
 * of an older policy may no longer reach the threshold — so a withdrawal whose
 * root nobody submitted in time, released or expired days later, could not be
 * settled with its own artifact. A root already trusted is always fine (TON
 * keeps one until the owner's settled line lets it go; NEAR never lets go).
 *
 * Telos's finality tree only grows, and a root is the tree as of some block (the
 * block its certificate's claim names): a root as of the burn block or later
 * proves the withdrawal with a new branch. So when the frozen root is not
 * trusted and its signers no longer carry the vault's threshold, the proof is
 * moved onto another root that covers the burn — a policy handover's (stored for
 * good, and trusted on the vault once it walked that handover) or another
 * withdrawal's, any route's: the roots are Telos's. One the vault trusts already
 * when there is one, else the newest whose certificate the vault can check
 * (reviews of 1f21ae2 R1, of daaddf5 R4). The branch comes from the local leaf
 * window (src/savanna/rebranch.ts), which keeps 30 days at least.
 *
 * When nothing works — the frozen signers fall short, or their weight cannot be
 * established, and no root covers the burn within the window — it says so
 * (`unavailable`), rather than hand out messages the vault might refuse (reviews
 * of daaddf5 R4, of 9b1c410 R5).
 */

import { keccak_256 } from '@noble/hashes/sha3.js';

import type { FinalizerPolicy } from '../savanna/policyDiff.ts';
import type { Rebranch } from '../savanna/rebranch.ts';
import type { WithdrawalArtifact } from '../savanna/withdrawalArtifact.ts';
import { frozenSubmitRoot, type SubmitRootArgs } from '../savanna/withdrawalProof.ts';

export type SettleRoot = {
  /** the certificate that makes the root trusted: sent unless it is already */
  submitRoot: SubmitRootArgs;
  /** the withdrawal's proof, folding to that root */
  release: WithdrawalArtifact['release'];
  trusted: boolean;
  /** the root, 0x hex */
  mroot: string;
  /** the block the root is the tree as of */
  asOf: number;
  /** the proof was moved off the frozen root */
  moved: boolean;
  /** where the root came from */
  source: 'frozen' | 'withdrawal' | 'handover';
  /** set when no message the vault would take can be built now: why */
  unavailable: string | null;
};

/** A certificate another withdrawal or a policy handover carries: a root to move a proof onto. */
export type RootCandidate = {
  /** the `submitRoot` as stored (a transition's with its pending half) */
  submitRoot: unknown;
  source: 'withdrawal' | 'handover';
  /** a withdrawal's domain; null for a handover */
  domain: string | null;
};

const bare = (h: string) => h.replace(/^0x/, '').toLowerCase();

/** The key ids (keccak256 of the raw key, bare hex) whose bits a certificate sets. */
export function signerIds(submitRoot: SubmitRootArgs): string[] {
  const bits = Buffer.from(bare(submitRoot.bits), 'hex');
  return [...new Set(submitRoot.policyKeys.filter((_, i) => (bits[i >> 3] >> (i & 7)) & 1).map(bare))];
}

/**
 * Whether the certificate's signers carry `policy`'s threshold, as Vault.tolk's
 * `verifyHeld` counts them: the weight, in `policy`, of every key whose bit is set.
 */
export function signersCarry(submitRoot: SubmitRootArgs, policy: FinalizerPolicy): boolean {
  const signers = new Set(signerIds(submitRoot));
  let weight = 0n;
  for (const f of policy.finalizers) {
    if (signers.has(Buffer.from(keccak_256(f.publicKey)).toString('hex'))) weight += f.weight;
  }
  return weight >= policy.threshold;
}

type Certificate = { submitRoot: SubmitRootArgs; mroot: string; generation: number; asOf: number };

/** A certificate's root and the block it is as of, or null for one that cannot serve (a transition stored without its pending half). */
function certificateOf(raw: unknown): Certificate | null {
  try {
    const submitRoot = frozenSubmitRoot(raw as any);
    const asOf = Number(submitRoot.finality.qcClaimBlockNum);
    if (!Number.isSafeInteger(asOf)) return null;
    return { submitRoot, mroot: bare(submitRoot.finality.finalityMroot), generation: Number(submitRoot.finality.activeGeneration), asOf };
  } catch {
    return null;
  }
}

export async function chooseRoot(o: {
  artifact: WithdrawalArtifact;
  /** the generation the vault's Telos client holds */
  vaultGeneration: number;
  /** whether a certificate's signers carry the threshold of the vault's generation; undefined when it cannot be told */
  carries: (submitRoot: SubmitRootArgs) => Promise<boolean | undefined>;
  /** the withdrawal's own domain: roots other withdrawals of it settled with are likely trusted */
  domain: string;
  isTrusted: (mrootHex: string) => Promise<boolean>;
  candidates: RootCandidate[];
  /** the artifact's proof moved onto a root as of `block`; throws when the leaf window cannot */
  move: (target: { mroot: string; block: number }) => Rebranch;
  /** how many candidates the vault is asked about (each a toncenter call) */
  trustChecks?: number;
  /** the frozen certificate cannot serve even after a walk: only another root will */
  avoidFrozen?: boolean;
  /** roots (bare hex) already tried and found unusable: the next is chosen */
  exclude?: ReadonlySet<string>;
}): Promise<SettleRoot> {
  const own = certificateOf(o.artifact.submitRoot);
  if (!own) throw new Error('the artifact\'s own certificate is from a transition block without its pending half: refreeze it');
  const frozen = (trusted: boolean, unavailable: string | null = null): SettleRoot => ({
    submitRoot: own.submitRoot, release: o.artifact.release, trusted, mroot: `0x${own.mroot}`, asOf: o.artifact.burnBlock,
    moved: false, source: 'frozen', unavailable,
  });

  if (await o.isTrusted(own.mroot)) return frozen(true);
  let ownCarries: boolean | undefined;
  if (!o.avoidFrozen) {
    // As old as the vault's policy or newer (then the handovers walk the vault there first): checked as is.
    if (own.generation >= o.vaultGeneration) return frozen(false);
    // Older, but its signers still carry the vault's threshold: checked as is too.
    ownCarries = await o.carries(own.submitRoot);
    if (ownCarries === true) return frozen(false);
  }

  // Other roots that cover the burn, one per root, the newest first.
  type Option = { c: Certificate; from: RootCandidate };
  const seen = new Set<string>([own.mroot, ...(o.exclude ?? [])]);
  const covering: Option[] = [];
  for (const from of o.candidates) {
    const c = certificateOf(from.submitRoot);
    if (!c || c.asOf < o.artifact.burnBlock || seen.has(c.mroot)) continue;
    seen.add(c.mroot);
    covering.push({ c, from });
  }
  covering.sort((a, b) => b.c.asOf - a.c.asOf);

  const moveOnto = (x: Option, trusted: boolean): SettleRoot | null => {
    try {
      const moved = o.move({ mroot: `0x${x.c.mroot}`, block: x.c.asOf });
      if (bare(moved.finalityMroot) !== x.c.mroot) return null;
      return {
        submitRoot: x.c.submitRoot, release: { ...o.artifact.release, ...moved }, trusted, mroot: `0x${x.c.mroot}`, asOf: x.c.asOf,
        moved: true, source: x.from.source, unavailable: null,
      };
    } catch {
      return null; // outside the leaf window, or the local tree disagrees: never offer a branch that did not fold
    }
  };

  // One the vault trusts already: no certificate to send. The handovers it walked first (they made it what
  // it is), then its own route's withdrawals, then the rest.
  const walked = (x: Option) => x.from.source === 'handover' && x.c.submitRoot.finality.lastPendingGeneration <= o.vaultGeneration;
  const sameDomain = (x: Option) => x.from.source === 'withdrawal' && x.from.domain === o.domain;
  const ask = [...covering.filter(walked), ...covering.filter((x) => !walked(x) && sameDomain(x)), ...covering.filter((x) => !walked(x) && !sameDomain(x))];
  for (const x of ask.slice(0, o.trustChecks ?? 4)) {
    if (!(await o.isTrusted(x.c.mroot))) continue;
    const r = moveOnto(x, true);
    if (r) return r;
  }
  // Else one whose certificate the vault can check: of its generation, an older one whose signers still carry
  // it, then a newer one — first those the held seats carry already (no walk), then the rest (the handovers
  // walked first).
  const older: Option[] = [];
  const newerCarried: Option[] = [];
  const newerRest: Option[] = [];
  for (const x of covering) {
    if (x.c.generation < o.vaultGeneration && (await o.carries(x.c.submitRoot)) === true) older.push(x);
    if (x.c.generation > o.vaultGeneration) ((await o.carries(x.c.submitRoot)) === true ? newerCarried : newerRest).push(x);
  }
  const checkable = [
    ...covering.filter((x) => x.c.generation === o.vaultGeneration),
    ...older,
    ...newerCarried,
    ...newerRest,
  ];
  for (const x of checkable) {
    const r = moveOnto(x, false);
    if (r) return r;
  }
  const why = `the frozen certificate is of generation ${own.generation} and the vault holds ${o.vaultGeneration}, ` + (
    o.avoidFrozen ? 'and no walk of the vault makes it checkable'
      : ownCarries === false ? 'whose threshold its signers no longer carry'
      : 'and whether its signers carry that threshold could not be read');
  return frozen(false, `${why}; no other root covering the burn can be reached within the leaf window: ` +
    'a newer certificate must be submitted to the vault first (a later withdrawal\'s, or a fresh one)');
}
