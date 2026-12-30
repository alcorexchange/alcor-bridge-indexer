/**
 * `submitRoot`'s arguments from live Telos blocks: the certificate over S, and
 * the root of R, the block S claims, held against the digest S commits to.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { savannaChain } from '../src/chains/savanna.ts';
import { PolicyTracker } from '../src/savanna/finality.ts';
import type { ShipBlock } from '../src/savanna/ship.ts';
import { certifyRoot, locateRootBlocks } from '../src/savanna/withdrawalArtifact.ts';
import { frozenSubmitRoot, namesClaimed } from '../src/savanna/withdrawalProof.ts';
import { Store } from '../services/indexer/db.ts';

const fx = JSON.parse(readFileSync(new URL('./fixtures/telos-certified-root.json', import.meta.url), 'utf8'));
const chain = savannaChain('telos-mainnet');

/** `finality_data` as state-history serves it, from a fixture's digest inputs. */
const finalityData = (f: any) => ({
  major_version: f.major_version, minor_version: f.minor_version,
  active_finalizer_policy_generation: f.active_generation, last_pending_finalizer_policy_generation: f.last_pending_generation,
  reversible_blocks_mroot: f.reversible_blocks_mroot, latest_qc_claim_block_num: f.qc_claim_block_num,
  latest_qc_claim_finality_digest: f.qc_claim_finality_digest, latest_qc_claim_timestamp: f.qc_claim_timestamp, base_digest: f.base_digest,
});
const window = [
  { this_block: { block_num: fx.r }, finality_data: finalityData(fx.claimed) },
  { this_block: { block_num: fx.s }, finality_data: finalityData(fx.finality) },
  { this_block: { block_num: fx.c }, finality_data: { latest_qc_claim_block_num: fx.s, latest_qc_claim_timestamp: fx.finality.timestamp } },
] as unknown as ShipBlock[];
const tracker = new PolicyTracker();
tracker.seed(fx.finality.last_pending_generation, fx.finality.last_pending_policy_digest, fx.finality.last_pending_policy_start);

/** The QC block extension over S: its block, strong votes of the active policy only, the signature. */
function qcExtension(): string {
  const votes = Buffer.from(fx.bits, 'hex');
  const num = Buffer.alloc(4);
  num.writeUInt32LE(fx.s);
  return Buffer.concat([num, Buffer.from([1, 21]), votes, Buffer.from([0]), Buffer.from([0xc0, 1]), Buffer.from(fx.sig, 'hex'), Buffer.from([0])]).toString('hex');
}
const input = (roots: Record<number, string>) => ({
  chain, window, tracker,
  rootAt: (n: number) => roots[n],
  policyFor: async (generation: number) => ({ generation, threshold: 15n, finalizers: [] }),
  rawBlock: async (n: number) => { assert.equal(n, fx.c); return { block_extensions: [[3, qcExtension()]] }; },
});
const blocks = locateRootBlocks(window, fx.claimed.qc_claim_block_num);

test('the certificate over S makes the root of R trusted: S and R as the chain has them', async () => {
  assert.deepEqual(blocks, { rBlock: fx.r, sBlock: fx.s, cBlock: fx.c, asOf: fx.claimed.qc_claim_block_num });
  const a = await certifyRoot(input({ [blocks.asOf]: fx.claimed.finality_mroot, [fx.r]: fx.finality.finality_mroot }), blocks);
  assert.equal(a.claimed.finalityMroot, `0x${fx.claimed.finality_mroot}`);
  assert.equal(a.claimed.timestamp, fx.claimed.timestamp);
  assert.equal(a.finality.finalityMroot, `0x${fx.finality.finality_mroot}`);
  assert.equal(a.finality.timestamp, fx.finality.timestamp);
  assert.equal(a.bits, `0x${fx.bits}`);
});

test('a claimed block that is not the one S commits to is refused by name', async () => {
  await assert.rejects(
    certifyRoot(input({ [blocks.asOf]: 'f0'.repeat(32), [fx.r]: fx.finality.finality_mroot }), blocks),
    /the signed block commits to/,
  );
});

test('stored arguments that name no claimed block are never handed out', () => {
  const old = { finality: {} as any, pending: { policy: '0x', bits: '0x', signature: '0x' } };
  assert.equal(namesClaimed(old as any), false);
  assert.throws(() => frozenSubmitRoot(old), /has to be frozen again/);
  assert.throws(() => frozenSubmitRoot({}), /has to be frozen again/);
});

test('a chain given another light client drops the roots of the one before, and only its own', () => {
  const store = new Store(':memory:');
  store.rootsOfClient(1, '0xAA');
  store.putRoot('0x01', 1, 100, 1, 1);
  store.putRoot('0x01', 1, 100, 1, 56);
  store.rootsOfClient(1, '0xaa');
  assert.equal(store.earliestRootCovering(100, 1)?.mroot, '0x01', 'the same client keeps them');
  store.rootsOfClient(1, '0xbb');
  assert.equal(store.earliestRootCovering(100, 1), undefined);
  assert.equal(store.earliestRootCovering(100, 56)?.mroot, '0x01');
});
