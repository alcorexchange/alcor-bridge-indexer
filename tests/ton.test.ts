/**
 * TON in the registry: its domains, how the environment turns it on, the
 * vault's logs as the indexer reads them, the vault's daily window, and the
 * shape of the messages a wallet sends to settle a withdrawal (the bridge
 * repository's contracts/ton/tests/settle.test.ts sends them to the vault).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bls12_381 } from '@noble/curves/bls12-381';
import { keccak_256 } from '@noble/hashes/sha3';
import { Address, beginCell, Cell, Dictionary } from '@ton/core';

import { relayedDepositEta, claimedWithdrawalEta } from '../src/chains/eta.ts';
import { TON_ADDRESS, TON_CHAINS, tonByDomain } from '../src/chains/ton.ts';
import { tonVaultAsset } from '../src/ton/client.ts';
import { ledgerRef, LOG, parseTonLog, unreadableTonLog } from '../src/ton/logs.ts';
import { fromHex } from '../src/sui/bcs.ts';
import { eip2537G2ToRaw } from '../src/sui/withdrawal.ts';
import { ATTACH, MAX_NEW_KEYS, MAX_SUBMIT_ROOT_ATTACH, OP, settleMessages } from '../src/ton/withdrawal.ts';
import { chainOfDomain, tonChains, type IndexerConfig } from '../services/indexer/config.ts';
import { tonOutflowLeft } from '../services/indexer/chains.ts';

const MAINNET = '1703391080095596199';
const TESTNET = '9385363029257814633';

test("TON's domains are the first eight bytes of each zero state's root hash, and classify as ton", () => {
  const [main, testnet] = TON_CHAINS;
  assert.equal(main.domain, MAINNET);
  assert.equal(testnet.domain, TESTNET);
  assert.equal(tonByDomain(TESTNET)?.id, 'ton-testnet');
  const cfg = { sources: [] } as unknown as IndexerConfig;
  assert.equal(chainOfDomain(cfg, MAINNET)?.kind, 'ton');
});

test('TON_TONCENTER and TON_TESTNET_TONCENTER turn each network on, `default` for toncenter.com', () => {
  assert.deepEqual(tonChains({}), []);
  const [t] = tonChains({ TON_TESTNET_TONCENTER: 'default' });
  assert.equal(t.chain.id, 'ton-testnet');
  const [m] = tonChains({ TON_TONCENTER: 'https://toncenter.example/api/' });
  assert.equal(m.chain.id, 'ton');
});

test("TON's timings are seconds both ways, and say they are not measured", () => {
  const ton = TON_CHAINS[0];
  assert.ok(relayedDepositEta(ton).seconds < 120);
  assert.ok(claimedWithdrawalEta(ton).seconds < 300);
  assert.equal(relayedDepositEta(ton).measured, false);
});

test('a TON address on Telos is 0x and 64 hex digits', () => {
  const ok = new RegExp(TON_ADDRESS);
  assert.ok(ok.test('0x' + 'ab'.repeat(32)));
  for (const a of ['ab'.repeat(32), '0x' + 'ab'.repeat(31), 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs', '0:' + 'ab'.repeat(32)]) assert.ok(!ok.test(a), a);
});

const snake = (text: string) => beginCell().storeBuffer(Buffer.from(text)).endCell();
const deposit = (memo?: string) => {
  const b = beginCell().storeUint(LOG.deposit, 32).storeUint(9n, 64).storeUint(240_000_000n, 128).storeUint(240_000_000n, 64)
    .storeUint(0x3d6e8000000000n, 64).storeUint(7n, 64).storeUint(0n, 64)
    .storeRef(beginCell().storeBuffer(Buffer.alloc(32)).storeBuffer(Buffer.alloc(32, 0xca)).storeBuffer(Buffer.alloc(32, 0xcb)).endCell());
  return (memo === undefined ? b.storeBit(0) : b.storeBit(1).storeRef(snake(memo))).endCell();
};

test('the vault\'s logs, field by field as include/alcor/ton_log.hpp reads them', () => {
  const d = parseTonLog(deposit('hello'));
  assert.ok(d && d.kind === 'deposit');
  assert.equal(d.nonce, 9n);
  assert.equal(d.raw, 240_000_000n);
  assert.equal(d.canonical, 240_000_000n);
  assert.equal(d.fillFee, 7n);
  assert.equal(d.token, '00'.repeat(32));
  assert.equal(d.from, 'ca'.repeat(32));
  assert.equal(d.refundTo, 'cb'.repeat(32));
  assert.equal(d.memo.toString(), 'hello');
  assert.equal(ledgerRef(d), '9');
  assert.equal((parseTonLog(deposit()) as any).memo.length, 0);
  assert.deepEqual(parseTonLog(beginCell().storeUint(LOG.voided, 32).storeUint(42n, 64).endCell()), { kind: 'voided', id: 42n });
  const r = parseTonLog(beginCell().storeUint(LOG.released, 32).storeUint(5n, 64).storeBuffer(Buffer.alloc(32, 1)).storeUint(100n, 64).storeUint(1n, 64).endCell());
  assert.deepEqual(r, { kind: 'released', id: 5n, recipient: '01'.repeat(32), amount: 100n, fee: 1n });
  assert.equal(parseTonLog(beginCell().storeUint(0x7362d09c, 32).storeUint(1n, 64).endCell()), null, 'another opcode');
  assert.equal(parseTonLog(beginCell().storeUint(LOG.deposit, 32).storeUint(1n, 64).endCell()), null, 'a deposit cut short');
});

test('a deposit whose memo is in a library cell is named, not skipped', () => {
  const library = new Cell({ exotic: true, bits: beginCell().storeUint(2, 8).storeBuffer(Buffer.alloc(32, 7)).endCell().bits });
  const honest = deposit('hello');
  const s = honest.beginParse();
  const bad = beginCell().storeBits(s.loadBits(s.remainingBits)).storeRef(honest.refs[0]).storeRef(library).endCell();
  assert.equal(parseTonLog(bad), null);
  assert.equal(unreadableTonLog(bad), 'deposit 9');
  assert.equal(unreadableTonLog(honest), null);
  assert.equal(unreadableTonLog(beginCell().storeUint(0x7362d09c, 32).storeUint(1n, 64).endCell()), null, 'not the vault\'s log');
});

test('the daily window: fixed, 24 hours from its start, null for no limit', () => {
  const a = { perPeriod: 100n, spent: 30n, periodStart: 1000 };
  assert.equal(tonOutflowLeft(a, 1000 + 3600), 70n);
  assert.equal(tonOutflowLeft(a, 1000 + 86_400), 100n, 'a new window');
  assert.equal(tonOutflowLeft({ ...a, spent: 150n }, 2000), 0n);
  assert.equal(tonOutflowLeft({ ...a, perPeriod: 0n }, 2000), null);
});

test('settle messages: to the vault, bounceable, in order, each with its attached TON', () => {
  const vault = `0:${'ab'.repeat(32)}`;
  const h32 = (b: number) => `0x${Buffer.alloc(32, b).toString('hex')}`;
  const finality = {
    majorVersion: 1, minorVersion: 0, activeGeneration: 9, lastPendingGeneration: 9, finalityMroot: h32(1), lastPendingPolicyDigest: h32(2), lastPendingPolicyStart: 5,
    reversibleBlocksMroot: h32(3), qcClaimBlockNum: 7, qcClaimFinalityDigest: h32(4), qcClaimTimestamp: 8, timestamp: 9, baseDigest: h32(5),
  };
  // A valid G2 point in EIP-2537 form: the generator.
  const g = bls12_381.G2.ProjectivePoint.BASE.toAffine();
  const be64 = (v: bigint) => Buffer.from(v.toString(16).padStart(128, '0'), 'hex');
  const signature = `0x${Buffer.concat([be64(g.x.c0), be64(g.x.c1), be64(g.y.c0), be64(g.y.c1)]).toString('hex')}`;
  const submitRoot = { finality: { ...finality, finalityMroot: h32(0xf0) }, claimed: finality, bits: '0x01', signature, policyKeys: [h32(6)], pending: { policy: '0x', bits: '0x', signature: '0x' } };
  const release = {
    id: '1', domain: MAINNET, token: h32(0), recipient: h32(7), amount: '10', deadline: '99', fee: '0', memo: '0x', recvSequence: '1', witness: h32(8),
    actionSiblings: [h32(9)], actionPath: '1', majorVersion: 1, minorVersion: 0, blockNum: 3, timestamp: 4, parentTimestamp: 3, finalityDigest: h32(10),
    treeSiblings: [], treePath: '0',
  };
  const artifact = { vault: `0x${'ab'.repeat(32)}`, release };
  const op = (m: { payload: string }) => Cell.fromBoc(Buffer.from(m.payload, 'base64'))[0].beginParse().loadUint(32);

  const all = settleMessages({ vault, artifact, submitRoot, learn: [], trusted: false, pastDeadline: false });
  assert.deepEqual(all.map(op), [OP.submitRoot, OP.release]);
  assert.deepEqual(all.map((m) => m.amount), [ATTACH.submitRoot, ATTACH.release]);
  for (const m of all) {
    assert.ok(Address.parse(m.address).equals(Address.parse(vault)));
    assert.ok(Address.isFriendly(m.address) && Address.parseFriendly(m.address).isBounceable, 'bounceable: a refusal comes back');
  }
  assert.deepEqual(settleMessages({ vault, artifact, submitRoot, learn: [], trusted: true, pastDeadline: true }).map(op), [OP.expire]);

  // Keys the vault does not hold ride inside SubmitRoot (light-client review 2026-11-04, TON-1): still two messages.
  const key = (i: number) => ({ raw: Uint8Array.from(Buffer.alloc(96, i)), pop: eip2537G2ToRaw(fromHex(signature)) });
  const two = settleMessages({ vault, artifact, submitRoot, learn: [key(1), key(2)], trusted: false, pastDeadline: false });
  assert.deepEqual(two.map(op), [OP.submitRoot, OP.release]);
  assert.equal(two[0].amount, String(BigInt(ATTACH.submitRoot) + 2n * BigInt(ATTACH.newKey)));
  assert.ok(BigInt(two[0].amount) <= MAX_SUBMIT_ROOT_ATTACH);
  const held = Cell.fromBoc(Buffer.from(two[0].payload, 'base64'))[0].refs[1].beginParse();
  held.skip(8 + 256); held.loadRef(); held.loadDict(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256));
  assert.deepEqual(held.loadDict(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell()).keys().sort(),
    [key(1), key(2)].map((k) => BigInt(`0x${Buffer.from(keccak_256(k.raw)).toString('hex')}`)).sort(), 'by their ids');
  assert.throws(() => settleMessages({ vault, artifact, submitRoot, learn: Array.from({ length: MAX_NEW_KEYS + 1 }, (_, i) => key(i)), trusted: false, pastDeadline: false }),
    /walk the handovers first/);
  // A transition is heavy already: one key (895k gas), not two (987k).
  // a packed policy: generation, threshold, one finalizer (no description, weight 1, a 96-byte key)
  const packed = `0x${'01000000'}${'0100000000000000'}01${'00'}${'0100000000000000'}60${'11'.repeat(96)}`;
  const transition = { ...submitRoot, pending: { policy: packed, bits: '0x01', signature } };
  const one = settleMessages({ vault, artifact, submitRoot: transition, learn: [key(1)], trusted: false, pastDeadline: false });
  assert.equal(one[0].amount, String(BigInt(ATTACH.submitRootTransition) + BigInt(ATTACH.newKey)));
  assert.ok(BigInt(one[0].amount) <= MAX_SUBMIT_ROOT_ATTACH, 'within what the courier allows');
  assert.throws(() => settleMessages({ vault, artifact, submitRoot: transition, learn: [key(1), key(2)], trusted: false, pastDeadline: false }), /brings 1; walk/);
  assert.equal(MAX_SUBMIT_ROOT_ATTACH, BigInt(ATTACH.submitRoot) + BigInt(MAX_NEW_KEYS) * BigInt(ATTACH.newKey));
});

test('a vault asset read through toncenter, which spells native TON\'s null wallet as an empty list', async () => {
  // the staging vault's `asset(0)`, as testnet toncenter answered it
  const center = { run: async () => ({ exitCode: 0, stack: [
    ['list', { '@type': 'tvm.list', elements: [] }], ['num', '0x1'], ['num', '0x5f5e100'], ['num', '0x174876e800'], ['num', '0x2540be400'],
    ['num', '0x1dcd6500'], ['num', '0x6ae7226b'], ['num', '-0x1'], ['num', '0x1d34ce80'],
  ] }) };
  const a = await tonVaultAsset(center as any, '0:00', '0'.repeat(64));
  assert.deepEqual(a, {
    token: '0'.repeat(64), wallet: null, scale: 1n, minDeposit: 100_000_000n, cap: 100_000_000_000n, perPeriod: 10_000_000_000n,
    spent: 500_000_000n, periodStart: 0x6ae7226b, enabled: true, held: 0x1d34ce80n,
  });
});
