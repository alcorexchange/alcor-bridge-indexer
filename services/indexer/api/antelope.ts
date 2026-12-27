/**
 * A withdrawal's release on WAX, XPR or Vaulta, for anyone who pushes it
 * without our relayers: the same transaction they push, built on request.
 *
 * Nothing is stored for these crossings — the relayer builds its proof as it
 * pushes — so this builds one from the sources the relayer uses: the burn's
 * traces and the finality data around it from Telos state-history (30 days),
 * the tree branch from this indexer's own leaves, headers from Telos RPC, and
 * the light client's state from the far chain.
 *
 * The answer is one transaction, `actions`, to push as it stands. When the
 * light client is behind Telos it is the step that moves it on instead
 * (`ready: false`): push it, then ask again. A relayer that was down for a day
 * leaves a few such steps; each answer is the next.
 *
 *   WAX, XPR   telosclient::prove for R, the first block whose certificate
 *              claims the burn (its header carries the root as of that claim),
 *              then waxvault::release folding the `wdlog` into that root.
 *              Behind: the proposer policy diffs it missed, proved in order.
 *   Vaulta     savannalc::submitroot for a root covering the burn under the
 *              finalizer policy it holds, then waxvault::release. Behind: the
 *              handovers it missed, one transition root each.
 *
 * `expire` instead of `release` once the deadline has passed by the chain's own
 * clock: that retires it so Telos refunds it, and takes the same proof.
 */

import { readFileSync } from 'node:fs';

import type { AntelopeChain } from '../../../src/chains/antelope.ts';
import {
  headerChainProof, releaseProof, rootBlock, telosHeader, treeHistory,
} from '../../../src/antelope/release.ts';
import {
  chainTime, isWdlog, lightClientHolds, releaseOrExpire, telosClientPolicy, vaultSettled, wdlogDeadline, wdlogVault,
} from '../../../src/antelope/vault.ts';
import { getTableRows, type RpcEndpoints } from '../../../src/net/antelope.ts';
import {
  lightClientGeneration, lightClientHasRoot, SavannaFollower, submitRootAction, type CertifiedRoot,
} from '../../../src/savanna/follower.ts';
import type { Frontier } from '../../../src/savanna/frontier.ts';
import { decodePolicy, packFinalizerPolicy } from '../../../src/savanna/policyDiff.ts';
import { treeThrough } from '../../../src/savanna/rebranch.ts';
import { fetchRange, fetchStatus, type FinalityData } from '../../../src/savanna/ship.ts';
import { decodeTraces, type ActionTrace } from '../../../src/savanna/traces.ts';
import type { TransferRow } from '../db.ts';
import type { Deps } from './deps.ts';
import { fail, type Reply } from './http.ts';

/** Blocks past a burn a certificate claiming it may take to come: the relayer's wait, a minute. */
const CLAIM_WAIT_BLOCKS = 120;
/** The same answer for a minute's worth of repeated asks: each build reads a hundred blocks of state-history. */
const FRESH_MS = 15_000;
/** Builds running at once, across all callers. */
const MAX_BUILDS = 3;

type Action = { account: string; name: string; authorization: { actor: string; permission: string }[]; data: Record<string, unknown> };

const built = new Map<string, { at: number; reply: Promise<Reply> }>();
let building = 0;

/** An Antelope account name, as `payer` must be. */
const ACCOUNT = /^[a-z1-5.]{1,12}$/;

/**
 * `/v1/proofs/w:<id>` for a withdrawal bound for an Antelope chain. `payer`
 * signs and pays (the actions take it as an argument); the recipient by default.
 */
export async function antelopeWithdrawalProof(deps: Deps, row: TransferRow, far: AntelopeChain, payerParam: string | null): Promise<Reply> {
  const payer = payerParam ?? row.evm_address ?? '';
  if (!ACCOUNT.test(payer)) return fail(400, 'INVALID_REQUEST', '`payer` is the account that signs and pays: an Antelope account name');
  const head = {
    key: row.key,
    direction: 'withdrawal',
    chain: far.id,
    burnBlock: row.src_block,
    status: row.status,
    deadline: row.deadline,
  };
  if (row.status === 'released' || row.status === 'refunded' || row.status === 'expired') {
    return { code: 200, body: { ...head, settled: true, note: `already settled on ${far.name}: nothing to push` } };
  }

  const cacheKey = `${row.key}:${payer}`;
  const hit = built.get(cacheKey);
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.reply;
  if (building >= MAX_BUILDS) return fail(429, 'RATE_LIMITED', 'this instance is building as many Antelope proofs as it takes; try again shortly');
  building++;
  const reply = build(deps, row, far, payer)
    .then((body): Reply => ({ code: 200, body: { ...head, ...body } }))
    .catch((err: Error): Reply => {
      built.delete(cacheKey);
      return err instanceof NotYet
        ? fail(404, 'PROOF_NOT_READY', err.message, { status: row.status })
        : fail(502, 'UPSTREAM_ERROR', err.message);
    })
    .finally(() => { building--; });
  built.set(cacheKey, { at: Date.now(), reply });
  for (const [k, v] of built) if (Date.now() - v.at > FRESH_MS) built.delete(k);
  return reply;
}

/** Not an error: the burn is too fresh, or the indexer's tree has not reached it yet. */
class NotYet extends Error {}

type Burn = {
  id: string;
  block: number;
  traces: ActionTrace[];
  window: Map<number, FinalityData>;
  /** The newest block read: the LIB, or a minute past the burn. */
  through: number;
  vault: string;
  deadline: number;
};

async function build(deps: Deps, row: TransferRow, far: AntelopeChain, payer: string): Promise<Record<string, unknown>> {
  const conf = deps.cfg.antelope.find((a) => a.chain.id === far.id);
  if (!conf) throw new Error(`this instance does not follow ${far.name} (${far.env}_RPC)`);
  const farRpc: RpcEndpoints = { rpc: [conf.rpc] };
  const burn = await readBurn(deps, row);
  if (await vaultSettled(farRpc, burn.vault, burn.id)) {
    return { settled: true, note: `already settled on ${far.name}: nothing to push` };
  }
  const [config] = await getTableRows(farRpc, { code: burn.vault, table: 'config' });
  if (!config) throw new Error(`${burn.vault} on ${far.name} has no config`);
  const lightClient: string = config.light_client;
  const action = releaseOrExpire(await chainTime(farRpc), burn.deadline);
  const common = {
    vault: burn.vault,
    lightClient,
    payer,
    action,
    ...(config.paused ? { paused: `${burn.vault} is paused: it refuses every release until it resumes` } : {}),
  };
  const steps = far.consensus === 'legacy'
    ? await legacySteps(deps, farRpc, lightClient, burn, payer)
    : await savannaSteps(deps, farRpc, lightClient, burn, payer);
  const auth = [{ actor: payer, permission: 'active' }];
  const actions: Action[] = steps.proofs.map((p) => ({ ...p, authorization: auth }));
  if (steps.release) actions.push({ account: burn.vault, name: action, authorization: auth, data: steps.release.args });
  return {
    rootBlock: steps.rootBlock ?? null,
    settled: false,
    ...common,
    ready: Boolean(steps.release),
    note: steps.note,
    actions,
  };
}

/** The burn's `wdlog`, its traces, and the finality data from the block before it to a minute past it. */
async function readBurn(deps: Deps, row: TransferRow): Promise<Burn> {
  const status = await fetchStatus(deps.cfg.ship);
  const from = row.src_block - 1;
  if (from < status.traceBegin) {
    throw new Error(`Telos state-history begins at ${status.traceBegin}; the burn in ${row.src_block} is older and only an archive can prove it`);
  }
  if (row.src_block >= status.lib) throw new NotYet(`Telos has not finalized the burn in ${row.src_block} yet`);
  const through = Math.min(status.lib, row.src_block + CLAIM_WAIT_BLOCKS);
  const range = await fetchRange(deps.cfg.ship, from, through, true);
  const window = new Map<number, FinalityData>();
  let traces: ActionTrace[] | undefined;
  for (const b of range.blocks) {
    if (b.finality_data) window.set(b.this_block.block_num, b.finality_data);
    if (b.this_block.block_num === row.src_block && b.traces) traces = decodeTraces(range.abi, b.traces);
  }
  if (!window.has(through)) throw new Error(`Telos state-history served blocks ${from}..${through} only to ${range.blocks.at(-1)?.this_block.block_num}`);
  const id = String(row.ref);
  const wdlog = traces?.find(isWdlog(deps.cfg.savanna.accounts.bridge, id));
  if (!traces || !wdlog) throw new Error(`no wdlog #${id} in Telos block ${row.src_block}`);
  return { id, block: row.src_block, traces, window, through, vault: wdlogVault(wdlog.data), deadline: wdlogDeadline(wdlog.data) };
}

type Steps = {
  /** Light-client actions, in order, without authorization. */
  proofs: { account: string; name: string; data: Record<string, unknown> }[];
  /** The release's arguments; absent while the light client has to be moved on first. */
  release?: Awaited<ReturnType<typeof releaseProof>>;
  rootBlock?: number;
  note: string;
};

/** The tree holding every leaf through `through`, branching for `block`; a NotYet while the indexer has not reached it. */
function localTree(deps: Deps, block: number, through: number) {
  const last = deps.savanna.leafStore.lastBlock ?? 0;
  if (last < through) throw new NotYet(`the indexer's finality tree is at ${last}, short of ${through}: ask again in a few seconds`);
  return treeThrough(deps.cfg.checkpointDir, deps.savanna.leafStore, through, block);
}

/** Where the digest of a block no certificate claims comes from: the local tree, and the policies in its frontier. */
function history(deps: Deps) {
  return treeHistory(
    (b) => localTree(deps, b, b).root,
    () => (JSON.parse(readFileSync(deps.cfg.stateFile, 'utf8')) as Frontier).policies ?? [],
  );
}

/** WAX and XPR: telosclient follows Telos's producers by their signatures. */
async function legacySteps(deps: Deps, farRpc: RpcEndpoints, lightClient: string, burn: Burn, payer: string): Promise<Steps> {
  const telos = deps.cfg.savanna.rpc;
  const found = rootBlock(burn.window, burn.block);
  if (!found) {
    if (burn.through - burn.block < CLAIM_WAIT_BLOCKS) throw new NotYet(`no certificate claims the burn in ${burn.block} yet`);
    throw new Error(`no certificate in the ${CLAIM_WAIT_BLOCKS} blocks after ${burn.block} claims it: there is no root to prove it under`);
  }
  const { r, asOf } = found;
  const policy = await telosClientPolicy(farRpc, lightClient);
  const header = await telosHeader(telos, r);

  // Behind Telos's producers — a change proposed by R that it never proved — the
  // next diff first, alone, as the relayer would have. Diffs go strictly in order.
  const next = policy.version + 1;
  const diffAt = deps.store.getProposerDiff(next);
  if (diffAt !== undefined && diffAt <= r) {
    const chain = await headerChainProof(telos, diffAt, policy.keys, policy.need, payer);
    return {
      proofs: [{ account: lightClient, name: 'prove', data: chain.args }],
      note:
        `${lightClient} holds proposer policy v${policy.version}, and Telos proposed v${next} in block ${diffAt}, ` +
        `before the root this withdrawal needs: this proves that block. Push it, then ask again`,
    };
  }

  const release = await releaseProof({
    chain: deps.cfg.savanna, rpc: telos, burn: burn.block, traces: burn.traces, window: burn.window,
    tree: localTree(deps, burn.block, asOf), history: history(deps),
    root: { block: r, finalityMroot: header.finalityMroot }, payer, pick: isWdlog(deps.cfg.savanna.accounts.bridge, burn.id),
  });
  const held = await lightClientHolds(farRpc, lightClient, r);
  const proofs = held ? [] : [{ account: lightClient, name: 'prove', data: (await headerChainProof(telos, r, policy.keys, policy.need, payer)).args }];
  return {
    proofs,
    release,
    rootBlock: r,
    note: held
      ? `${lightClient} already holds block ${r}: the release alone`
      : `proves Telos block ${r}, whose root holds the burn, then releases against it — one transaction`,
  };
}

/** Vaulta: savannalc follows Telos's finalizers by their certificates. */
async function savannaSteps(deps: Deps, farRpc: RpcEndpoints, lightClient: string, burn: Burn, payer: string): Promise<Steps> {
  const held = await lightClientGeneration(farRpc, lightClient);
  const follower = await followerAround(deps, burn);
  const activeAtBurn = burn.window.get(burn.block)!.active_finalizer_policy_generation;

  // Behind Telos's finalizers: the next handover it missed first, alone.
  if (held < activeAtBurn) {
    const [step] = await follower.policiesAfter(held, activeAtBurn);
    const s = step && (await follower.transitionRoot(step.block, held));
    if (!s) throw new Error(`${lightClient} holds policy ${held}, and no handover to ${step?.generation ?? held + 1} could be built`);
    const handover = submitRootAction(lightClient, payer, s);
    return {
      proofs: [{ account: handover.account, name: handover.name, data: handover.data }],
      note: `${lightClient} holds finalizer policy ${held}, and Telos finalized the burn under ${activeAtBurn}: ` +
        `this hands it over to ${step.generation}. Push it, then ask again`,
    };
  }

  // A root near the burn when the held policy signed there; a recent one when it has moved on since.
  let s: CertifiedRoot | undefined = held === activeAtBurn ? await follower.rootCovering(burn.block, held) : undefined;
  if (!s) {
    const lib = (await fetchStatus(deps.cfg.ship)).lib;
    await follower.load(lib - 60, lib);
    follower.final = lib;
    s = await follower.rootCovering(burn.block, held, lib - 60);
  }
  if (!s) throw new NotYet(`no certificate of finalizer policy ${held} covers the burn yet`);
  const release = await releaseProof({
    chain: deps.cfg.savanna, rpc: deps.cfg.savanna.rpc, burn: burn.block, traces: burn.traces, window: burn.window,
    tree: localTree(deps, burn.block, s.asOf), history: history(deps),
    root: { block: s.asOf, finalityMroot: s.root }, payer, pick: isWdlog(deps.cfg.savanna.accounts.bridge, burn.id),
  });
  const has = await lightClientHasRoot(farRpc, lightClient, s.asOf);
  const root = submitRootAction(lightClient, payer, s);
  return {
    proofs: has ? [] : [{ account: root.account, name: root.name, data: root.data }],
    release,
    rootBlock: s.asOf,
    note: has
      ? `${lightClient} already holds the root as of ${s.asOf}: the release alone`
      : `submits the Telos root as of block ${s.asOf}, which holds the burn, then releases against it — one transaction`,
  };
}

/**
 * A follower holding the burn's minute of finality data and the policies in
 * force there. Its keys come from the indexer's own store where it has them, so
 * nothing has to be searched for in state-history.
 */
async function followerAround(deps: Deps, burn: Burn): Promise<SavannaFollower> {
  const follower = new SavannaFollower(deps.cfg.savanna, deps.cfg.ship);
  const frontier = JSON.parse(readFileSync(deps.cfg.stateFile, 'utf8')) as Frontier;
  const finalizer_policies = (frontier.policies ?? []).flatMap((p) => {
    const stored = deps.store.getPolicy(p.generation);
    return stored ? [{ generation: p.generation, packed: Buffer.from(packFinalizerPolicy(decodePolicy(stored.body))).toString('hex') }] : [];
  });
  await follower.seed(burn.block, { ...frontier, finalizer_policies });
  for (const [n, fd] of burn.window) follower.observe(n, fd);
  follower.final = burn.through;
  return follower;
}
