/**
 * proveReceipt with two vault deposits in one block: whichever form the
 * transaction is named in — hash or index — the proof must carry that
 * transaction's receipt, not the block's first matching log. Ethereum block
 * 26320331 held d:1:107 (tx 105) and d:1:108 (tx 126); 108's proofs, pinned by
 * hash, carried 107's receipt and could never credit 108. Inside one receipt
 * the nonce picks the log: `forward` sweeps several tokens in one transaction.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Trie } from '@ethereumjs/trie';

import { proveReceipt, encodeReceipt, receiptKey } from '../src/evm/receiptProof.ts';
import type { Exec } from '../src/evm/exec.ts';

const VAULT = '0x3e447d533321ad6a8412f97034ac295a9ff8d858';
const DEPOSIT = '0x13b5e8bb47a4ed47ba8b8a0cc1a517faa77d886adcf4b02e4fe0c014712a936f';
const OTHER = '0x' + '11'.repeat(20);
const word = (n: number) => n.toString(16).padStart(64, '0');

const receipt = (index: number, logs: { address: string; nonce: number }[]) => ({
  transactionIndex: '0x' + index.toString(16),
  transactionHash: '0x' + word(0xa000 + index),
  type: '0x2',
  status: '0x1',
  cumulativeGasUsed: '0x' + (21000 * (index + 1)).toString(16),
  logsBloom: '0x' + '00'.repeat(256),
  // A Deposit's data: amount, canonical, telosTo, nonce — the nonce is word 3.
  logs: logs.map((l) => ({
    address: l.address,
    topics: [DEPOSIT],
    data: '0x' + word(1) + word(2) + word(3) + word(l.nonce),
  })),
});

const RECEIPTS = [
  receipt(0, [{ address: OTHER, nonce: 0 }]),
  receipt(1, [{ address: VAULT, nonce: 107 }]),
  receipt(2, []),
  receipt(3, [{ address: OTHER, nonce: 0 }, { address: VAULT, nonce: 108 }]),
  // One `forward` sweeping two tokens: two vault deposits in one transaction.
  receipt(4, [{ address: VAULT, nonce: 109 }, { address: VAULT, nonce: 110 }]),
];

const exec: Exec = {
  urls: [],
  rpc: async () => RECEIPTS,
  head: async () => 0,
  logs: async () => [],
};

async function root(): Promise<Uint8Array> {
  const trie = await Trie.create({ useKeyHashing: false });
  for (const r of RECEIPTS) await trie.put(receiptKey(Number(r.transactionIndex)), encodeReceipt(r));
  return trie.root();
}

const wantLog = { address: VAULT, topic0: DEPOSIT };

test('a hash pins the receipt: the second deposit in the block is proved, not the first', async () => {
  const proof = await proveReceipt(1, await root(), RECEIPTS[3].transactionHash, { ...wantLog, ref: 108n }, exec);
  assert.equal(proof.receiptIndex, 3);
  assert.equal(proof.logIndex, 1);
  assert.equal(proof.txHash, RECEIPTS[3].transactionHash);
});

test('an index pins the receipt the same way', async () => {
  const proof = await proveReceipt(1, await root(), 3, wantLog, exec);
  assert.equal(proof.receiptIndex, 3);
  assert.equal(proof.logIndex, 1);
});

test('a pinned transaction without the log is refused, not swapped for another', async () => {
  await assert.rejects(
    proveReceipt(1, await root(), RECEIPTS[2].transactionHash, wantLog, exec),
    /carries no matching log/,
  );
});

test('a hash outside the block is refused', async () => {
  await assert.rejects(proveReceipt(1, await root(), '0x' + word(0xdead), wantLog, exec), /is not in block/);
});

test('without a target the first matching log of the block is proved', async () => {
  const proof = await proveReceipt(1, await root(), undefined, wantLog, exec);
  assert.equal(proof.receiptIndex, 1);
  assert.equal(proof.logIndex, 0);
});

test('the nonce picks the deposit out of a transaction that carries two', async () => {
  const proof = await proveReceipt(1, await root(), RECEIPTS[4].transactionHash, { ...wantLog, ref: 110n }, exec);
  assert.equal(proof.receiptIndex, 4);
  assert.equal(proof.logIndex, 1);
});

test('two deposits in one transaction and no nonce: refused, not the first guessed', async () => {
  await assert.rejects(
    proveReceipt(1, await root(), RECEIPTS[4].transactionHash, wantLog, exec),
    /carries 2 matching logs/,
  );
});

test('a nonce the transaction does not carry is refused', async () => {
  await assert.rejects(
    proveReceipt(1, await root(), RECEIPTS[3].transactionHash, { ...wantLog, ref: 107n }, exec),
    /carries no matching log/,
  );
});
