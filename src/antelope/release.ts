/**
 * A Telos withdrawal's release on WAX, XPR or Vaulta: the header chain
 * `telosclient::prove` takes, and the action proof `waxvault::release` folds.
 * Built by the relayers as they push, and by `/v1/proofs` for anyone who
 * releases without them.
 *
 * Everything is recomputed and folded here before it is returned, the way
 * withdrawalProof.ts does for Ethereum. A proof that leaves this module is one
 * the contracts should accept.
 *
 * Where the pieces come from:
 *   headers + producer signatures   Telos RPC get_raw_block (any block log)
 *   traces + finality_data          Telos SHiP (30 days on our node)
 *   finality tree branch            the indexer's leaf files and checkpoints
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { BlockTimestamp, Checksum256, PublicKey, Signature } from '@wharfkit/antelope';

import { treeProof, foldProof, type IncrementalTree, type Step } from '../proof/merkle.ts';
import { Writer, timestampToSlot, type SlotEpoch } from '../proof/pack.ts';
import { finalityLeafBytes } from '../savanna/tree.ts';
import { actionDigestSavanna, receiptsInExecutionOrder, savannaWitness, type ActionTrace } from '../savanna/traces.ts';
import { parseInstantFinalityExtension, Reader } from '../savanna/policyDiff.ts';
import { slotAndDigest } from '../savanna/finality.ts';
import type { FinalityData as ShipFinalityData } from '../savanna/ship.ts';
import { hex, unhex } from '../wax/legacy.ts';
import { shownUrl } from '../net/fetchJson.ts';
import { Transient } from '../net/transient.ts';

// ---- headers ------------------------------------------------------------------

export type TelosHeader = {
  num: number;
  id: string;
  packed: Uint8Array;
  producer: string;
  signature: string;
  /** Recovered from the signature over the id. */
  key: string;
  /** The header's action_mroot: under Savanna, the finality tree root. */
  finalityMroot: string;
  /** The raw proposer_policy_diff this block carries, if any. */
  proposerDiff?: Uint8Array;
  /** The QC this block's producer built on. */
  qcClaim: { blockNum: number; isStrongQc: boolean };
};

async function rpc(url: string, path: string, body: unknown) {
  const r = await fetch(url + path, { method: 'POST', body: JSON.stringify(body) });
  // shownUrl: a paid endpoint's key may sit in its path, and this message reaches the logs and alerts.
  if (!r.ok) throw new Error(`${shownUrl(url + path)}: ${r.status} ${await r.text()}`);
  return r.json();
}

/** get_raw_block from the first endpoint that serves it. A block just past the head does not exist yet; wait for it rather than fail. */
async function rawBlock(urls: string[], num: number): Promise<any> {
  for (let attempt = 0; attempt < 240; attempt++) {
    for (const url of urls) {
      try { return await rpc(url, '/v1/chain/get_raw_block', { block_num_or_id: num }); } catch { /* next */ }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`block ${num}: no endpoint served it in two minutes`);
}

/** One header from get_raw_block, packed and checked against the chain's own id. */
export async function telosHeader(urls: string[], num: number): Promise<TelosHeader> {
  const raw = await rawBlock(urls, num);
  const exts: Array<[number, string]> = raw.header_extensions ?? [];
  const w = new Writer().u32(BlockTimestamp.from(raw.timestamp).value.toNumber()).name(raw.producer).u16(raw.confirmed)
    .raw(unhex(raw.previous)).raw(unhex(raw.transaction_mroot)).raw(unhex(raw.action_mroot)).u32(raw.schedule_version)
    .raw(new Uint8Array([0])).varuint32(exts.length);
  for (const [type, data] of exts) { const d = unhex(data); w.u16(type).varuint32(d.length).raw(d); }
  const packed = w.done();

  const id = new Uint8Array(sha256(packed));
  id.set([(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255], 0);
  const idHex = hex(id);
  if (raw.id && raw.id !== idHex) throw new Error(`block ${num}: header does not rebuild to its id`);
  const ext = exts.find(([type]) => type === 2);
  if (!ext) throw new Error(`block ${num}: not a Savanna header`);
  const finality = parseInstantFinalityExtension(unhex(ext[1]));
  return {
    num,
    id: idHex,
    packed,
    producer: raw.producer,
    signature: raw.producer_signature,
    key: Signature.from(raw.producer_signature).recoverDigest(Checksum256.from(id)).toString(),
    finalityMroot: raw.action_mroot,
    proposerDiff: finality.proposerPolicyDiffRaw,
    qcClaim: finality.qcClaim,
  };
}

/**
 * telosclient::prove arguments for `from`, following telosclient's rule: the
 * headers must show Telos finalized `from` — H1 with a strong QC on it, then H2
 * with a strong QC on H1 — and `need` distinct policy keys must sign at H2 or
 * after. One signature per key.
 *
 * `need` comes from the number of producers, not of keys: two producers can
 * share a key (on Telos today, telosusa1111 and votetelosusa do), and the
 * contract counts seats for the threshold but distinct keys for signers.
 */
export async function headerChainProof(urls: string[], from: number, policyKeys: Set<string>, need: number, payer: string, maxHeaders = 400) {
  const headers: TelosHeader[] = [];
  const signed = new Map<string, number>();
  let h1: number | undefined;
  let h2: number | undefined;
  for (let n = from; signed.size < need; n += 20) {
    if (headers.length >= maxHeaders) throw new Error(`block ${from}: ${signed.size} of ${need} signers in ${maxHeaders} headers`);
    const batch = await Promise.all(Array.from({ length: 20 }, (_, i) => telosHeader(urls, n + i)));
    for (const h of batch) {
      if (signed.size >= need) break;
      // `previous` is bytes 14..46 of the packed header.
      // The headers run past the LIB, where a microfork, or two endpoints on
      // different branches, can hand over a seam; a fresh read gets one branch.
      if (headers.length && hex(h.packed.subarray(14, 46)) !== headers[headers.length - 1].id) {
        throw new Transient(`block ${h.num} does not chain onto ${h.num - 1}`);
      }
      headers.push(h);
      const i = headers.length - 1;
      if (h1 === undefined && h.qcClaim.isStrongQc && h.qcClaim.blockNum >= from) h1 = i;
      else if (h1 !== undefined && h2 === undefined && h.qcClaim.isStrongQc && h.qcClaim.blockNum >= headers[h1].num) h2 = i;
      if (h2 === undefined) continue;
      const k = PublicKey.from(h.key).toString();
      if (policyKeys.has(k) && !signed.has(k)) signed.set(k, i);
    }
  }
  return {
    target: headers[0],
    args: {
      payer,
      headers: headers.map((h) => hex(h.packed)),
      sigs: [...signed.values()].map((i) => ({ index: i, sig: headers[i].signature })),
    },
  };
}


/**
 * What the digest of a block no certificate claims is computed from: the tree
 * root as of an earlier block, and the finalizer policy pending then.
 */
export type TreeHistory = {
  rootAt: (block: number) => string;
  lastPending: (generation: number) => { digest: string; startSlot: number };
};

/**
 * That history from a finality tree and the finalizer policies its frontier
 * knows (`tree-state.json`'s `policies`): read on each call, since both move.
 */
export function treeHistory(
  rootAt: (block: number) => string,
  policies: () => { generation: number; digest: string; startSlot: number }[],
): TreeHistory {
  return {
    rootAt,
    lastPending: (generation) => {
      const p = policies().find((x) => x.generation === generation);
      if (!p) throw new Transient(`the indexer knows no finalizer policy of generation ${generation} yet`);
      return { digest: p.digest, startSlot: p.startSlot };
    },
  };
}

/**
 * R: the first block in `win` whose certificate claims `burn` or a block after
 * it, and `asOf`, that claim — R's root is the tree as of it. Claims only move
 * forward, so once one passes a burn nothing ever claims the burn itself (about
 * two blocks in a thousand: Telos 499627785, withdrawal 1275); a root as of a
 * later block holds its leaf all the same.
 */
export function rootBlock(win: Map<number, FinalityData>, burn: number): { r: number; asOf: number } | undefined {
  let best: { r: number; asOf: number } | undefined;
  for (const [n, fd] of win) {
    const claim = fd.latest_qc_claim_block_num;
    if (n > burn && claim >= burn && (best === undefined || n < best.r)) best = { r: n, asOf: claim };
  }
  return best;
}

/** The proposer policy version a raw `proposer_policy_diff` announces: its first field. */
export const diffVersion = (diff: Uint8Array): number => new DataView(diff.buffer, diff.byteOffset).getUint32(0, true);

/**
 * The proposer policy version a packed `signed_block` proposes, if it proposes
 * one: from the diff in its instant-finality header extension. What telosclient
 * has to prove, in order, to follow Telos's producers.
 */
export function proposedVersion(block: Uint8Array): number | undefined {
  const r = new Reader(block);
  r.bytes(114); // timestamp, producer, confirmed, previous, transaction_mroot, action_mroot, schedule_version
  if (r.bool()) return undefined; // new_producers: a legacy block, from before Savanna
  for (let count = r.varuint32(); count > 0; count--) {
    const type = r.u16();
    const data = r.varbytes();
    if (type !== 2) continue;
    const diff = parseInstantFinalityExtension(data).proposerPolicyDiffRaw;
    return diff ? diffVersion(diff) : undefined;
  }
  return undefined;
}

// ---- the action proof ------------------------------------------------------------

export type FinalityData = Omit<ShipFinalityData, 'latest_qc_claim_timestamp'> & {
  /** A block_timestamp: SHiP's ABI decoder hands it over as an ISO string. */
  latest_qc_claim_timestamp: number | string;
};

/** The contract takes slots; normalise here so the hash and the arguments agree. */
const slot = (chain: SlotEpoch, v: number | string) => (typeof v === 'number' ? v : timestampToSlot(chain, v));
const withSlot = (chain: SlotEpoch, fd: FinalityData): ShipFinalityData => ({ ...fd, latest_qc_claim_timestamp: slot(chain, fd.latest_qc_claim_timestamp) });

const toSteps = (steps: Step[]) => steps.map((s) => ({ sibling: s.sibling.replace(/^0x/, ''), left: s.left }));

/**
 * waxvault::release arguments for the action `pick` selects in block `burn`.
 *
 * `window` maps block number to finality data for at least burn-1 .. burn+1.
 * Slots and the burn's finality digest come from whichever block claims the one
 * in question, as the indexer does; for a block none claims, from its header
 * and computed over `history`.
 */
export async function releaseProof(input: {
  /** The chain the action is on, whose finality tree it folds into: Telos. */
  chain: SlotEpoch;
  /** That chain's RPC, for the parent's header when no certificate claims the parent. */
  rpc: string[];
  burn: number;
  traces: ActionTrace[];
  pick: (t: ActionTrace) => boolean;
  window: Map<number, FinalityData>;
  /** A tree holding the burn's leaf, through the block its root is as of. */
  tree: { root: string; tree: IncrementalTree };
  /** For a burn no certificate claims: its digest is computed from these. */
  history: TreeHistory;
  /**
   * Where the vault will look the root up: the light client's row number and
   * the root it holds. telosclient keys a root by the block carrying it (R),
   * savannalc by the block it is as of.
   */
  root: { block: number; finalityMroot: string };
  payer: string;
}) {
  const { chain } = input;
  /**
   * A certificate may skip a block (about two in a thousand) — none in the
   * window then claims it, and its slot comes from its own header.
   */
  const carrier = (n: number) => {
    for (const fd of input.window.values()) if (fd.latest_qc_claim_block_num === n) return withSlot(chain, fd);
    return undefined;
  };
  const headerSlot = async (n: number) => timestampToSlot(chain, (await rawBlock(input.rpc, n)).timestamp);
  const fdBurn = input.window.get(input.burn);
  if (!fdBurn) throw new Error(`no finality data for ${input.burn}`);
  const own = await slotAndDigest(chain, {
    finalityData: withSlot(chain, fdBurn),
    carrier: carrier(input.burn),
    headerSlot: () => headerSlot(input.burn),
    rootAt: input.history.rootAt,
    lastPending: input.history.lastPending,
  });

  const ordered = receiptsInExecutionOrder(input.traces);
  const index = ordered.findIndex(input.pick);
  if (index < 0) throw new Error(`block ${input.burn}: no matching action`);
  const action = ordered[index];

  const actionLeaves = ordered.map(actionDigestSavanna);
  const actionSteps = treeProof(actionLeaves, index);
  if (hex(foldProof(actionLeaves[index], actionSteps)) !== fdBurn.action_mroot) {
    throw new Error('action branch does not fold to the block action_mroot');
  }

  const leaf = {
    major_version: fdBurn.major_version,
    minor_version: fdBurn.minor_version,
    block_num: input.burn,
    timestamp: own.slot,
    parent_timestamp: carrier(input.burn - 1)?.latest_qc_claim_timestamp ?? (await headerSlot(input.burn - 1)),
    finality_digest: own.digest,
    action_mroot: fdBurn.action_mroot,
  };
  const leafHash = finalityLeafBytes(chain, {
    majorVersion: leaf.major_version, minorVersion: leaf.minor_version, blockNum: leaf.block_num,
    timestamp: leaf.timestamp, parentTimestamp: leaf.parent_timestamp,
    finalityDigest: leaf.finality_digest, actionMroot: leaf.action_mroot,
  });

  // The root the light client holds must be the tree's root.
  if (input.tree.root !== input.root.finalityMroot) {
    throw new Error(`tree root for ${input.burn} is ${input.tree.root}, row ${input.root.block} says ${input.root.finalityMroot}`);
  }
  const treeSteps = input.tree.tree.proof(leafHash, input.tree.root);
  if (hex(foldProof(leafHash, treeSteps)) !== input.root.finalityMroot) {
    throw new Error('tree branch does not fold to the finality root');
  }

  return {
    action,
    args: {
      payer: input.payer,
      root_block: input.root.block,
      leaf,
      tree_branch: toSteps(treeSteps),
      data: action.data,
      recv_sequence: action.receipt!.recvSequence.toString(),
      witness: hex(savannaWitness(action.receipt!)),
      action_branch: toSteps(actionSteps),
    },
  };
}

