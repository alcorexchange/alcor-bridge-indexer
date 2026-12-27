/**
 * Releasing on WAX, XPR and Vaulta without the relayers: what a `wdlog` names,
 * which Telos block proposes a producer change, and what `/v1/proofs` answers
 * before it builds anything. The builds themselves were checked against the
 * relayers' own pushes on mainnet (w:4428 WAX, w:4433 XPR, w:4442 Vaulta,
 * 2026-12-16: every action identical).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { diffVersion, proposedVersion, rootBlock } from '../src/antelope/release.ts';
import { releaseOrExpire, signerThreshold, wdlogDeadline, wdlogVault } from '../src/antelope/vault.ts';
import { antelopeById } from '../src/chains/antelope.ts';
import { antelopeWithdrawalProof } from '../services/indexer/api/antelope.ts';

/** `wdlog` 7 the ledger emitted for the WAX test vault (tests/relayer/route.test.ts). */
const WDLOG_7 = '070000000000000097a8d13c7b48641008f073d4660b9efbb710f07f35970b9efbb706585553440000000800000000804b5134404b4c00000000002c17bd6a00000000000000000000000000';

/**
 * Telos 504797489, which proposed proposer policy v8105, and the block after
 * it, packed as telosclient takes them (the WAX relayer proved v8105 with them).
 */
const PROPOSES_8105 = '5b9c6a65909d74716a4ca3ca00001e169930b35e4356599c9ea28ab5714f0b83c326f1f48f6441072d4a36b0e6100000000000000000000000000000000000000000000000000000000000000000b53fa9447e36d2042b1b6457b81335f8d7840c840eb44129ec044dd2ffedb5f30000008000010200ff023099161e0101640100000f00000000000000020f0014000210000c62696769726f6e6270746578010000000000000060753f3dc779786a0f939ce47c10597cff221b26d1635cae13a3ba68350333ea60fcae8bdbe64c90c97afe121d00a3fa0e714321439a081b516a1bb327e6c94fdd676b11bfaadc3a0486c08b43ac4b7340d8d274caea2aff12f13964dae53fb11714000c74656c6f73616d69676f73730100000000000000607ca0ca5881a299cb07da09d4fc4e4791d6583a388f00d35f9d9d8ca5ce6548924407a8678974a2461aae743dd9505610cfac48618ec9c34b5c4ec67c5dac7580e6a12d2cb06ee69bc90d09f36cb5b4a2db4f240b81e5988634f562cf3390d51001a91f00005b9c6a650205001400020000d055ae67d2eb983b0001000000010003163ef314b29954229752986a46bddb3f76e26c74303a5a7bca174f7f7dfb3cbd010005008031654e1a4ca3ca00010000000100031338aa4a608661385577e67dd9b294e27e84502911846c23638a6cf75a8145b30100';
const AFTER_IT = '5c9c6a65909d74716a4ca3ca00001e169931f221c6c2a9b5900fa5d0fc4d2e7050d05fd256bf7b2d9fee1734b269629b937b4666aeaab235f1e6b27e8aee9c6df931f2a476995b83c15f2a5a1ebdceee7489da92ef17f71817976210e290cf9fd996d200151f912c556830c4b2200000008000010200073199161e010000';

test('wdlog: the vault it names and its deadline', () => {
  assert.equal(wdlogVault(WDLOG_7), 'qzxtw2vaultz');
  assert.equal(wdlogDeadline(WDLOG_7), 0x6abd172c);
  assert.throws(() => wdlogVault(WDLOG_7.slice(0, 100)), /not an Antelope-shaped wdlog/);
});

test('a header proposing a producer change is found, and its version read', () => {
  assert.equal(proposedVersion(Buffer.from(PROPOSES_8105, 'hex')), 8105);
  assert.equal(proposedVersion(Buffer.from(AFTER_IT, 'hex')), undefined);
  // A diff opens with its version, little-endian.
  assert.equal(diffVersion(Uint8Array.from([0xa9, 0x1f, 0, 0, 7])), 8105);
});

test('the root block: the first one claiming the burn, or past it when none claims it', () => {
  const fd = (claim: number) => ({ latest_qc_claim_block_num: claim }) as any;
  assert.deepEqual(rootBlock(new Map([[99, fd(98)], [100, fd(99)], [101, fd(100)], [102, fd(101)]]), 100), { r: 101, asOf: 100 });
  // 100 is never claimed: the first block claiming past it holds its leaf all the same.
  assert.deepEqual(rootBlock(new Map([[101, fd(99)], [102, fd(101)], [103, fd(102)]]), 100), { r: 102, asOf: 101 });
  assert.equal(rootBlock(new Map([[101, fd(99)]]), 100), undefined);
});

test('release up to the deadline, expire after it; 2/3+1 of the seats, never under the floor', () => {
  assert.equal(releaseOrExpire(100, 100), 'release');
  assert.equal(releaseOrExpire(101, 100), 'expire');
  assert.equal(signerThreshold(21, 0), 15);
  assert.equal(signerThreshold(4, 4), 4);
});

test('/v1/proofs for an Antelope withdrawal: nothing built for a settled one, and the payer must be a name', async () => {
  const wax = antelopeById('wax')!;
  const row: any = { key: 'w:9', ref: 9, src_block: 100, status: 'released', deadline: 0, evm_address: 'bob', domain: wax.domain, direction: 'withdrawal' };
  const deps: any = {};
  const settled: any = await antelopeWithdrawalProof(deps, row, wax, null);
  assert.equal(settled.code, 200);
  assert.equal(settled.body.settled, true);
  assert.equal(settled.body.chain, 'wax');
  const bad: any = await antelopeWithdrawalProof(deps, { ...row, status: 'provable' }, wax, '0xNotAName');
  assert.equal(bad.code, 400);
});
