/**
 * A frozen withdrawal artifact (`assembleWithdrawalArtifact`) as the JSON
 * arguments of the NEAR vault's `submit_root` and `release` / `expire`
 * (contracts/near).
 *
 * The artifact is the one the EVM path freezes; NEAR takes the same pieces as
 * the Sui package does — the Antelope signature bytes (192, affine
 * little-endian), a branch as a list of sides, the `wdlog` data itself — every
 * byte string in base64, as near-sdk's `Base64VecU8`.
 */
import { decodeWdlog, type FinalityInputs, type SubmitRootArgs, type WdlogPayload } from '../savanna/withdrawalProof.ts';
import { fromHex } from '../sui/bcs.ts';
import { nearAddress } from './logs.ts';
import { eip2537G2ToRaw, wdlogData } from '../sui/withdrawal.ts';

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const b64hex = (s: string) => b64(fromHex(s));

/** A Solidity-style branch (siblings + bitmask, bit i set = node on the left) as two lists. */
function branch(siblings: string[], path: string): { siblings: string[]; left: boolean[] } {
  return { siblings: siblings.map(b64hex), left: siblings.map((_, i) => ((BigInt(path) >> BigInt(i)) & 1n) === 1n) };
}

const finality = (f: FinalityInputs) => ({
  major_version: f.majorVersion,
  minor_version: f.minorVersion,
  active_generation: f.activeGeneration,
  last_pending_generation: f.lastPendingGeneration,
  finality_mroot: b64hex(f.finalityMroot),
  last_pending_policy_digest: b64hex(f.lastPendingPolicyDigest),
  last_pending_policy_start: f.lastPendingPolicyStart,
  reversible_blocks_mroot: b64hex(f.reversibleBlocksMroot),
  qc_claim_block_num: f.qcClaimBlockNum,
  qc_claim_finality_digest: b64hex(f.qcClaimFinalityDigest),
  qc_claim_timestamp: f.qcClaimTimestamp,
  timestamp: f.timestamp,
  base_digest: b64hex(f.baseDigest),
});

/** `submit_root`'s arguments, from a frozen artifact's root half or a handover. */
export function submitRootArgs(s: SubmitRootArgs) {
  const p = s.pending;
  const transition = !!p.policy && p.policy !== '0x';
  return {
    finality: finality(s.finality),
    claimed: finality(s.claimed),
    bits: b64hex(s.bits),
    signature: b64(eip2537G2ToRaw(fromHex(s.signature))),
    // keccak256 of each key of the signing policy, in its order: the EVM client's key identity, and this one's.
    policy_keys: s.policyKeys.map(b64hex),
    pending_policy: transition ? b64hex(p.policy) : null,
    pending_bits: transition ? b64hex(p.bits) : null,
    pending_signature: transition ? b64(eip2537G2ToRaw(fromHex(p.signature))) : null,
  };
}

/**
 * The `proof` argument of `release` and `expire`. `width` is the far chain's
 * address width in the `wdlog` Telos packed: 32 for NEAR and Solana, 20 for an
 * EVM-shaped route (Tron) — the proof must carry the action's bytes as they are.
 */
export function proofArg(artifact: any, width: 20 | 32 = 32) {
  const r = artifact.release;
  const action = branch(r.actionSiblings, r.actionPath);
  const tree = branch(r.treeSiblings, r.treePath);
  return {
    data: b64(wdlogData(artifact.vault, r, width)),
    recv_sequence: String(r.recvSequence),
    witness: b64hex(r.witness),
    action_siblings: action.siblings,
    action_left: action.left,
    major_version: r.majorVersion,
    minor_version: r.minorVersion,
    block_num: r.blockNum,
    timestamp: r.timestamp,
    parent_timestamp: r.parentTimestamp,
    finality_digest: b64hex(r.finalityDigest),
    tree_siblings: tree.siblings,
    tree_left: tree.left,
  };
}

/**
 * One function call a NEAR wallet sends to the vault, as near-api-js and the
 * wallet selector take it: `deposit` in yoctoNEAR and `gas` in gas units, both
 * decimal strings. Storage is paid from the deposit and the rest refunded, so
 * 0.01 NEAR covers any one call.
 */
export type NearCall = { contract: string; method: string; args: Record<string, unknown>; deposit: string; gas: string };

/** 0.01 NEAR: more than any single call's storage but a policy's; the vault refunds the rest. */
export const CALL_DEPOSIT = '10000000000000000000000';
/**
 * 0.05 NEAR for `install_policy`, as scripts/near-advance-policy.ts attaches:
 * a policy seats every finalizer and may bring new keys; the rest is refunded.
 */
export const INSTALL_DEPOSIT = '50000000000000000000000';
/**
 * 100 Tgas. What is not burnt is refunded, but the sender must hold the whole
 * amount at the network's highest price first: 300 Tgas asked for ~0.31 NEAR.
 * The heaviest call measured is `set_policy` at 30 Tgas; a release with its
 * callback and fee transfer reserves 50.
 */
export const CALL_GAS = '100000000000000';

export const nearCallOf = (contract: string, method: string, args: Record<string, unknown>): NearCall =>
  ({ contract, method, args, deposit: method === 'install_policy' ? INSTALL_DEPOSIT : CALL_DEPOSIT, gas: CALL_GAS });

/**
 * Why a list of calls is not one that settles a withdrawal on `vault`, or null.
 * What a sender signs on an indexer's word must be only this: every call to the vault, each policy walked as
 * `submit_root` then `install_policy`, keys taught by `register_key`, at most
 * one `submit_root` for the withdrawal's root, and one `release` or `expire`
 * last — nothing else the vault has (a deposit, a fee claim), and no call
 * attaching or burning more than `nearCallOf` gives it.
 */
export function settleRefusal(vault: string, calls: NearCall[]): string | null {
  if (!calls.length || calls.length > MAX_SETTLE_CALLS) return `${calls.length} calls: 1 to ${MAX_SETTLE_CALLS}`;
  const letters: string[] = [];
  for (const [i, c] of calls.entries()) {
    if (c.contract !== vault) return `call ${i} is to ${c.contract}, not the vault ${vault}`;
    const letter = SETTLE_LETTERS[c.method];
    if (!letter) return `call ${i} is ${c.method}, not one that settles a withdrawal`;
    const most = nearCallOf(vault, c.method, {}).deposit;
    if (!/^\d+$/.test(String(c.deposit)) || BigInt(c.deposit) > BigInt(most)) return `call ${i} attaches ${c.deposit} yocto, more than ${most}`;
    if (!/^\d+$/.test(String(c.gas)) || BigInt(c.gas) > BigInt(CALL_GAS)) return `call ${i} asks for ${c.gas} gas, more than ${CALL_GAS}`;
    letters.push(letter);
  }
  return SETTLE_ORDER.test(letters.join('')) ? null : `the calls go ${calls.map((c) => c.method).join(', ')}: not walk, keys, root, then release or expire`;
}

/**
 * The withdrawal a settlement's last call (`release` / `expire`) pays out, read
 * from the proof it sends: what is signed, not what the indexer says it is. Throws when the proof's data
 * does not decode.
 */
export function settledWithdrawal(calls: NearCall[]): WdlogPayload {
  const data = String((calls.at(-1)?.args as any)?.proof?.data ?? '');
  return decodeWdlog(`0x${Buffer.from(data, 'base64').toString('hex')}`);
}

/**
 * Why `calls` cannot be signed as the settlement of withdrawal `key` on `vault`
 * of `domain`, or the withdrawal they pay out. Only settling calls
 * (`settleRefusal`), and a proof that is that withdrawal's: its id, domain and
 * vault; a `release` naming its token and, when it names one, its recipient.
 * What the courier and scripts/near-release.ts both check before signing, on
 * what is signed rather than on what the indexer says.
 */
export function settleTerms(o: { vault: string; domain: string; key: string }, calls: NearCall[]): WdlogPayload | string {
  const refused = settleRefusal(o.vault, calls);
  if (refused) return `the indexer's calls: ${refused}`;
  let w: WdlogPayload;
  try {
    w = settledWithdrawal(calls);
  } catch (err) {
    return `the proof's withdrawal does not decode: ${(err as Error).message}`;
  }
  const bare = (h: string) => h.replace(/^0x/, '').toLowerCase();
  if (`w:${w.id}` !== o.key) return `the proof settles w:${w.id}, not ${o.key}`;
  if (String(w.domain) !== o.domain || bare(w.vault) !== nearAddress(o.vault)) return `the proof is for domain ${w.domain}, vault ${w.vault}`;
  const last = calls.at(-1)!;
  if (last.method === 'release') {
    const { token, recipient } = last.args as { token?: unknown; recipient?: unknown };
    if (typeof token !== 'string' || nearAddress(token) !== bare(w.token)) return `the release names token ${token}, the withdrawal ${w.token}`;
    if (recipient != null && (typeof recipient !== 'string' || nearAddress(recipient) !== bare(w.recipient))) {
      return `the release names recipient ${recipient}, the withdrawal ${w.recipient}`;
    }
  }
  return w;
}

/**
 * The account a withdrawal pays, by name. The withdrawal carries only sha256 of
 * it; the vault's `release` takes the name and checks it hashes to that. The
 * burn's memo names it (`<domain>:0x<sha256>:<fee>:<account>`, a hop's
 * `…|<back>|<account>`), or it is `known` from the vault's logs. Null when
 * neither hashes to the recipient: its owner releases it.
 */
export function recipientOf(w: Pick<WdlogPayload, 'recipient' | 'memo'>, known: string | null): string | null {
  const memo = Buffer.from(w.memo.replace(/^0x/, ''), 'hex').toString('utf8');
  const recipient = w.recipient.replace(/^0x/, '').toLowerCase();
  return [memo, known].find((name): name is string => !!name && nearAddress(name) === recipient) ?? null;
}

/** The most calls one settlement takes: a walk of `MAX_WALK` handovers with a few keys each, then the root. */
export const MAX_SETTLE_CALLS = 64;
const SETTLE_LETTERS: Record<string, string> = { register_key: 'k', submit_root: 's', install_policy: 'i', release: 'r', expire: 'e', request: 'q' };
/**
 * Walk steps (keys, root, policy), then keys, the withdrawal's root at most once,
 * then release or expire — or, to the NEAR signer, `request`.
 */
const SETTLE_ORDER = /^(k*si)*k*s?[req]$/;

/** The two calls that walk the vault's client over one policy handover: its root, then its policy. */
export function handoverCalls(vault: string, s: SubmitRootArgs): NearCall[] {
  return [
    nearCallOf(vault, 'submit_root', submitRootArgs(s)),
    nearCallOf(vault, 'install_policy', { packed: b64hex(s.pending.policy) }),
  ];
}
