import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TOPICS } from '../src/chains/evm.ts';
import { tronAddress, tronByDomain, tronHex } from '../src/chains/tron.ts';
import { wdlogData } from '../src/sui/withdrawal.ts';
import { proofArg } from '../src/near/withdrawal.ts';
import { tronDepositRow, tronLogRow } from '../services/indexer/tronVault.ts';

test('a ledger address and its T… spelling, both ways (USDT-TRC20)', () => {
  assert.equal(tronAddress('0xa614f803b6fd780986a42c78ec9c7f77e6ded13c'), 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t');
  assert.equal(tronHex('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'), '0xa614f803b6fd780986a42c78ec9c7f77e6ded13c');
  assert.throws(() => tronHex('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u'), /checksum/);
  assert.throws(() => tronAddress('0x' + '11'.repeat(32)), /20 bytes/);
});

test('the domain is TVM chain id 0x2b6653dc', () => {
  assert.equal(tronByDomain('728126428')?.id, 'tron');
});

test('wdlog in the 20-byte shape is withdrawal 36 as Telos packed it', () => {
  const data = wdlogData('0x6eecb6c4ade518ce1f0641bc57f2fd2a7334baa5', {
    id: 36, domain: 97, token: '0x2724f7cd73f9450b147552887ee0af2f3e66bb06', recipient: '0x' + '11'.repeat(20),
    amount: 2000000, deadline: 1791164029, fee: 0, memo: '0x' + Buffer.from('refund:97:5001').toString('hex'),
  }, 20);
  assert.equal(Buffer.from(data).toString('hex'),
    '24000000000000006100000000000000146eecb6c4ade518ce1f0641bc57f2fd2a7334baa5142724f7cd73f9450b147552887ee0af2f3e66bb0614111111111111111111111111111111111111111180841e00000000007dfec26a0000000000000000000000000e726566756e643a39373a35303031');
});

test('a vault log: Released pays, Voided expires', () => {
  const log = (topic: string) => ({ blockNumber: '0x10', transactionHash: '0xab', topics: [topic, '0x' + '0'.repeat(62) + '2a'] });
  assert.deepEqual(
    [tronLogRow(log(TOPICS.released), 1).status, tronLogRow(log(TOPICS.voided), 1).status, tronLogRow(log(TOPICS.voided), 1).key],
    ['released', 'expired', 'w:42'],
  );
});

test('a vault Deposit: the row of the vault\'s nonce, its Tron transaction, its token and who deposited', () => {
  const word = (n: number) => n.toString(16).padStart(64, '0');
  const topic = (hex20: string) => '0x' + '0'.repeat(24) + hex20;
  // d:728126428:0 on mainnet: 10 USDT from TJtcY8GrpoWXr5bXCvFSSbXJN6zNvoTbAw.
  const r = tronDepositRow('728126428', {
    blockNumber: '0x20', transactionHash: '0xcd',
    topics: [TOPICS.deposit, topic('A614F803B6FD780986A42C78EC9C7F77E6DED13C'), topic('61dab2e52c09c5209d99bd196868445333611509')],
    data: '0x' + word(5_000_000) + word(5_000_000) + word(1) + word(7),
  }, 1);
  assert.deepEqual([r.key, r.ref, r.src_tx, r.src_block], ['d:728126428:7', 7, 'cd', 32]);
  assert.equal(r.token, '0xa614f803b6fd780986a42c78ec9c7f77e6ded13c');
  assert.equal(r.evm_address, '0x61dab2e52c09c5209d99bd196868445333611509', 'the depositor, as the ledger keeps a Tron address');
});

test('the NEAR signer\'s proof carries the wdlog as Telos packed it for Tron: 20-byte addresses (NV-7)', () => {
  const release = {
    id: 36, domain: 97, token: '0x2724f7cd73f9450b147552887ee0af2f3e66bb06', recipient: '0x' + '11'.repeat(20),
    amount: 2000000, deadline: 1791164029, fee: 0, memo: '0x', actionSiblings: [], actionPath: '0', treeSiblings: [], treePath: '0',
    recvSequence: 1, witness: '0x' + '00'.repeat(32), majorVersion: 1, minorVersion: 0, blockNum: 1, timestamp: 0, parentTimestamp: 0,
    finalityDigest: '0x' + '00'.repeat(32),
  };
  const vault = '0x6eecb6c4ade518ce1f0641bc57f2fd2a7334baa5';
  const p = proofArg({ vault, release }, 20);
  assert.equal(Buffer.from(p.data, 'base64').toString('hex'), Buffer.from(wdlogData(vault, release, 20)).toString('hex'));
  // The width a NEAR route packs refuses a Tron withdrawal outright: every one of them failed this way before.
  assert.throws(() => proofArg({ vault, release }), /32-byte wdlog field is 20 bytes/);
});
