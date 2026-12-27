/**
 * Tron's deposits and voids as Wormhole VAAs (services/indexer/tronVault.ts):
 * what a vault log leaves to freeze, and the VAA frozen into the store once the
 * block is final and the guardians signed — under the Tron gateway, at
 * finality, the deposit then `provable` — or left queued until then.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_KEYS, signedVaa, testGuardians } from './fixtures/guardians.ts';
import { parseVaa, signedBy } from '../src/wormhole/vaa.ts';
import { TOPICS } from '../src/chains/evm.ts';
import { TRON_CHAINS } from '../src/chains/tron.ts';
import type { Exec } from '../src/evm/exec.ts';
import { Store } from '../services/indexer/db.ts';
import type { TronConfig } from '../services/indexer/config.ts';
import { enqueue, followTron, freezeTron, toFreezeOf } from '../services/indexer/tronVault.ts';
import { LEVEL, WormholeProver } from '../services/indexer/wormhole.ts';

const chain = TRON_CHAINS[0]!;
const VAULT = '0x' + '11'.repeat(20);
const ANNOUNCER = '0x' + '22'.repeat(20);
const USDT = '0x' + '33'.repeat(20);
const CORE = chain.wormhole.core;
const EMITTER = '00'.repeat(12) + '22'.repeat(20);
const TX = 'ab'.repeat(32);

const tron: TronConfig = {
  chain, signer: 'signer.near', nearRpc: [], api: ['http://tron.test'], vault: VAULT, releaser: '0x' + '44'.repeat(20),
  gateway: 'tron.g.alcor', announcer: ANNOUNCER, formerAnnouncers: [],
};

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(v);
  return b;
};
const w = (v: bigint | number) => BigInt(v).toString(16).padStart(64, '0');

/** The vault's deposit message (AlcorVault `_announceDeposit`). */
function depositPayload(canonical: bigint, nonce: bigint): Buffer {
  return Buffer.concat([
    Buffer.of(1), Buffer.from(VAULT.slice(2), 'hex'), Buffer.from(USDT.slice(2), 'hex'), Buffer.alloc(20, 0xaa),
    Buffer.alloc(16), u64(canonical), u64(42n), u64(nonce), Buffer.alloc(20, 0xbb), u64(0n), u64(0n), Buffer.alloc(2),
  ]);
}
const voidPayload = (id: bigint) => Buffer.concat([Buffer.of(2), Buffer.from(VAULT.slice(2), 'hex'), u64(id)]);

/** `LogMessagePublished` as java-tron's JSON-RPC returns it: the EVM shape, 20-byte addresses. */
function published(sequence: bigint, payload: Buffer) {
  const padded = payload.toString('hex').padEnd(Math.ceil(payload.length / 32) * 64, '0');
  return {
    address: CORE,
    topics: [TOPICS.messagePublished, '0x' + ANNOUNCER.slice(2).padStart(64, '0')],
    data: '0x' + w(sequence) + w(0) + w(128) + w(LEVEL.finalized) + w(payload.length) + padded,
  };
}

/** A VAA over a body from Tron (chain 70), signed by `signers` of the test set (tests/fixtures/guardians.ts). */
function vaaBytes(sequence: bigint, payload: Buffer, signers = 13): Buffer {
  const body = Buffer.alloc(51);
  body.writeUInt16BE(70, 8);
  Buffer.from(EMITTER, 'hex').copy(body, 10);
  body.writeBigUInt64BE(sequence, 42);
  body[50] = LEVEL.finalized;
  return signedVaa(Buffer.concat([body, payload]), signers);
}

/** java-tron: one receipt, `finalized` supported, `safe` refused (checked 2026-12-06). */
function exec(receipt: unknown, finalized: number): Exec {
  return {
    rpc: async (method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionReceipt') {
        assert.equal(params[0], `0x${TX}`);
        return receipt;
      }
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'safe') throw new Error('TAG safe not supported');
        return { number: '0x' + finalized.toString(16) };
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as Exec;
}

const cfg = { savanna: { rpc: ['http://telos.test'], accounts: { bridge: 'bridge.alcor' } } } as any;
const prover = (receipt: unknown, finalized: number) =>
  new WormholeProver(cfg, { id: 'tron', chainId: Number(chain.domain), vault: VAULT, wormhole: { ...chain.wormhole, announcer: ANNOUNCER } }, 'tron.g.alcor', exec(receipt, finalized), testGuardians);

let signed = new Map<bigint, Buffer>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  signed = new Map();
  globalThis.fetch = (async (input: string | URL) => {
    const m = String(input).match(/signed_vaa\/70\/([0-9a-f]+)\/(\d+)$/);
    if (!m) throw new Error(`unexpected fetch ${input}`);
    assert.equal(m[1], EMITTER, 'asked under the announcer, left-padded');
    const bytes = signed.get(BigInt(m[2]!));
    return bytes ? Response.json({ vaaBytes: bytes.toString('base64') }) : new Response('', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('a deposit and a void leave a message to freeze, a release nothing', () => {
  const data = '0x' + w(1) + w(2) + w(3) + w(7);
  assert.deepEqual(toFreezeOf(chain.domain, { blockNumber: '0x10', transactionHash: `0x${TX}`, topics: [TOPICS.deposit], data }),
    { key: `d:${chain.domain}:7`, kind: 'deposit', ref: 7, block: 16, tx: TX });
  assert.deepEqual(toFreezeOf(chain.domain, { blockNumber: '0x10', transactionHash: `0x${TX}`, topics: [TOPICS.voided, '0x' + w(5)] }),
    { key: 'v:5', kind: 'void', ref: 5, block: 16, tx: TX });
  assert.equal(toFreezeOf(chain.domain, { blockNumber: '0x10', transactionHash: `0x${TX}`, topics: [TOPICS.released, '0x' + w(5)] }), null);
});

test('a final deposit with its VAA out is frozen under the Tron gateway and becomes provable', async () => {
  const store = new Store(':memory:');
  const payload = depositPayload(5_000_000n, 7n);
  const receipt = { blockNumber: '0x64', logs: [published(3n, payload)] };
  signed.set(3n, vaaBytes(3n, payload));
  enqueue(store, tron, [{ key: `d:${chain.domain}:7`, kind: 'deposit', ref: 7, block: 100, tx: TX }]);

  assert.equal(await freezeTron(store, tron, prover(receipt, 100)), 1);
  const body = JSON.parse(store.getProof(`d:${chain.domain}:7`)!.body);
  assert.equal(body.strategy, 'wormhole');
  assert.equal(body.level, 'finalized');
  assert.equal(body.sequence, '3');
  assert.deepEqual(body.gateway, ['tron.g.alcor', vaaBytes(3n, payload).toString('hex')]);
  assert.equal(store.getTransfer(`d:${chain.domain}:7`)?.status, 'provable');
  // Nothing left queued: a second round has nothing to do.
  assert.equal(await freezeTron(store, tron, prover(receipt, 100)), 0);
});

test('a void is frozen as one', async () => {
  const store = new Store(':memory:');
  const payload = voidPayload(5n);
  signed.set(9n, vaaBytes(9n, payload));
  enqueue(store, tron, [{ key: 'v:5', kind: 'void', ref: 5, block: 100, tx: TX }]);
  assert.equal(await freezeTron(store, tron, prover({ blockNumber: '0x64', logs: [published(9n, payload)] }, 120)), 1);
  assert.equal(JSON.parse(store.getProof('v:5')!.body).sequence, '9');
});

test('a VAA the gateway would refuse is not stored: it stays queued for a good one (TB3-6)', async () => {
  const store = new Store(':memory:');
  const payload = depositPayload(5_000_000n, 8n);
  const receipt = { blockNumber: '0x64', logs: [published(4n, payload)] };
  signed.set(4n, vaaBytes(4n, payload, 12)); // a quorum of 19 is 13
  enqueue(store, tron, [{ key: `d:${chain.domain}:8`, kind: 'deposit', ref: 8, block: 100, tx: TX }]);
  assert.equal(await freezeTron(store, tron, prover(receipt, 100)), 0);
  assert.equal(store.hasProof(`d:${chain.domain}:8`), false);
  signed.set(4n, vaaBytes(4n, payload));
  assert.equal(await freezeTron(store, tron, prover(receipt, 100)), 1);
});

test('signedBy checks a VAA as the gateway does', () => {
  const body = Buffer.concat([Buffer.alloc(51), Buffer.from('payload')]);
  assert.equal(signedBy(parseVaa(signedVaa(body)), TEST_KEYS), null);
  assert.match(signedBy(parseVaa(signedVaa(body, 12)), TEST_KEYS)!, /quorum is 13 of 19/);
  const tampered = signedVaa(body);
  tampered[tampered.length - 1] ^= 1;
  assert.match(signedBy(parseVaa(tampered), TEST_KEYS)!, /not guardian 0's/);
  const swapped = signedVaa(body);
  const first = Buffer.from(swapped.subarray(6, 72));
  swapped.copy(swapped, 6, 72, 138);
  first.copy(swapped, 72);
  assert.match(signedBy(parseVaa(swapped), TEST_KEYS)!, /guardian 0 after 1/);
  assert.match(signedBy(parseVaa(signedVaa(body)), TEST_KEYS.slice(0, 10))!, /quorum is 7 of 10|outside a set of 10/);
});

test('a block not final yet, or a message not signed yet, stays queued', async () => {
  const store = new Store(':memory:');
  const payload = depositPayload(5_000_000n, 7n);
  const receipt = { blockNumber: '0x64', logs: [published(3n, payload)] };
  enqueue(store, tron, [{ key: `d:${chain.domain}:7`, kind: 'deposit', ref: 7, block: 100, tx: TX }]);

  assert.equal(await freezeTron(store, tron, prover(receipt, 99)), 0, 'not final');
  assert.equal(await freezeTron(store, tron, prover(receipt, 100)), 0, 'final, not signed');
  assert.equal(store.hasProof(`d:${chain.domain}:7`), false);

  signed.set(3n, vaaBytes(3n, payload));
  assert.equal(await freezeTron(store, tron, prover(receipt, 100)), 1, 'signed now');
});

test('a VAA for another payload than was published is not stored', async () => {
  const store = new Store(':memory:');
  const payload = depositPayload(5_000_000n, 7n);
  signed.set(3n, vaaBytes(3n, depositPayload(9_000_000n, 7n)));
  enqueue(store, tron, [{ key: `d:${chain.domain}:7`, kind: 'deposit', ref: 7, block: 100, tx: TX }]);
  assert.equal(await freezeTron(store, tron, prover({ blockNumber: '0x64', logs: [published(3n, payload)] }, 100)), 0);
  assert.equal(store.hasProof(`d:${chain.domain}:7`), false);
});

test('a message published again is still frozen from the repeat after a restart: the queue keeps its transaction', async () => {
  const store = new Store(':memory:');
  const key = `d:${chain.domain}:7`;
  const first = depositPayload(5_000_000n, 7n);
  const REPEAT = 'cd'.repeat(32);
  store.upsertTransfer({ key, direction: 'deposit', ref: 7, status: 'seen', domain: chain.domain, src_tx: TX, src_block: 100, src_time: 1 });
  store.setMeta(`tron:${chain.id}:${VAULT}:next-block`, '200');
  // The node: head 300; the vault wrote nothing new; the core holds the repeat, in its own transaction.
  globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
    const { method, params } = JSON.parse(String(init?.body));
    const result = method === 'eth_blockNumber' ? '0x12c'
      : method === 'eth_getLogs' && params[0].address === CORE ? [{ ...published(5n, first), blockNumber: '0xd2', transactionHash: `0x${REPEAT}` }]
      : method === 'eth_getLogs' ? []
      : method === 'eth_getBlockByNumber' ? (params[0] === 'safe' ? undefined : { number: '0xfa' })
      : undefined;
    if (result === undefined) return Response.json({ jsonrpc: '2.0', id: 1, error: { message: `unexpected ${method}` } });
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  }) as typeof fetch;
  const receipts: Record<string, unknown> = { [`0x${REPEAT}`]: { blockNumber: '0xd2', logs: [published(5n, first)] } };
  const execOf = (): Exec => ({
    rpc: async (method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionReceipt') return receipts[String(params[0])] ?? null;
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'safe') throw new Error('TAG safe not supported');
        return { number: '0xfa' };
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as Exec);
  const proverOf = () => new WormholeProver(cfg, { id: 'tron', chainId: Number(chain.domain), vault: VAULT, wormhole: { ...chain.wormhole, announcer: ANNOUNCER } }, 'tron.g.alcor', execOf(), testGuardians);

  await followTron(store, tron, proverOf()); // no VAA yet: queued, in the store
  assert.equal(store.hasProof(key), false);
  // A restart: a new prover with no note of the repeat; the guardians have signed it by now.
  globalThis.fetch = (async (input: string | URL) => {
    const m = String(input).match(/signed_vaa\/70\/[0-9a-f]+\/(\d+)$/);
    return m && m[1] === '5' ? Response.json({ vaaBytes: vaaBytes(5n, first).toString('base64') }) : new Response('', { status: 404 });
  }) as typeof fetch;
  assert.equal(await freezeTron(store, tron, proverOf()), 1);
  assert.equal(JSON.parse(store.getProof(key)!.body).sequence, '5');
});
