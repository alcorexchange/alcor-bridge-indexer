/**
 * A Wormhole route's proof (services/indexer/wormhole.ts): which of the
 * announcer's two messages is frozen, and when — the `finalized` one once the
 * block is final, the `safe` one before that only within the route's
 * optimistic limit, and nothing (`NotYet`) otherwise.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { signedVaa, testGuardians } from './fixtures/guardians.ts';

import { EVM_CHAINS, TOPICS } from '../src/chains/evm.ts';
import { NotYet, type LogToFreeze } from '../src/proof/prover.ts';
import { EvmFollower } from '../services/indexer/evm.ts';
import { Store } from '../services/indexer/db.ts';
import { fastVerdict } from '../services/indexer/fast.ts';
import { fetchVaa } from '../src/wormhole/vaa.ts';
import { LEVEL, WormholeProver, announcedIn, decodeDepositMessage, decodeVoidMessage } from '../services/indexer/wormhole.ts';
import type { Exec } from '../src/evm/exec.ts';

const VAULT = '0x' + '11'.repeat(20);
const ANNOUNCER = '0x' + '22'.repeat(20);
const USDC = '0x' + '33'.repeat(20);
const NATIVE = '0x' + '00'.repeat(20);
const CORE = EVM_CHAINS.base!.wormhole!.core;
const chain = { ...EVM_CHAINS.base!, vault: VAULT, wormhole: { ...EVM_CHAINS.base!.wormhole!, announcer: ANNOUNCER } };
const EMITTER = '00'.repeat(12) + '22'.repeat(20);

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(v);
  return b;
};

/** The vault's deposit message (AlcorVault `_announceDeposit`). */
function depositPayload(token: string, canonical: bigint, nonce: bigint, memo = ''): Buffer {
  const m = Buffer.from(memo);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(m.length);
  return Buffer.concat([
    Buffer.of(1), Buffer.from(VAULT.slice(2), 'hex'), Buffer.from(token.slice(2), 'hex'), Buffer.alloc(20, 0xaa),
    Buffer.alloc(16), u64(canonical), u64(42n), u64(nonce), Buffer.alloc(20, 0xbb), u64(0n), u64(0n), len, m,
  ]);
}

const voidPayload = (id: bigint) => Buffer.concat([Buffer.of(2), Buffer.from(VAULT.slice(2), 'hex'), u64(id)]);

/** `LogMessagePublished(sender, sequence, nonce, payload, level)` as the core logs it. */
function published(sequence: bigint, payload: Buffer, level: number, sender = ANNOUNCER) {
  const w = (v: bigint | number) => BigInt(v).toString(16).padStart(64, '0');
  const padded = payload.toString('hex').padEnd(Math.ceil(payload.length / 32) * 64, '0');
  return {
    address: CORE,
    topics: [TOPICS.messagePublished, '0x' + sender.slice(2).padStart(64, '0')],
    data: '0x' + w(sequence) + w(0) + w(128) + w(level) + w(payload.length) + padded,
  };
}

/** A VAA over a body, signed by 13 of the test set (tests/fixtures/guardians.ts). */
function vaaBytes(sequence: bigint, level: number, payload: Buffer): Buffer {
  const body = Buffer.alloc(51);
  body.writeUInt16BE(30, 8);
  Buffer.from(EMITTER, 'hex').copy(body, 10);
  body.writeBigUInt64BE(sequence, 42);
  body[50] = level;
  return signedVaa(Buffer.concat([body, payload]));
}

function exec(receipt: unknown, safe: number, finalized: number): Exec {
  return {
    rpc: async (method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionReceipt') return receipt;
      if (method === 'eth_getBlockByNumber') return { number: '0x' + (params[0] === 'safe' ? safe : finalized).toString(16) };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as Exec;
}

const cfg = {
  savanna: { rpc: ['http://telos.test'], accounts: { bridge: 'bridge.alcor' } },
  accounts: { gateway: 'eth.g.alcor' },
} as any;

/** What Wormhole has signed so far, by sequence; and the ledger's routes. */
let signed = new Map<bigint, Buffer>();
const realFetch = globalThis.fetch;
beforeEach(() => {
  signed = new Map();
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const vaa = url.match(/signed_vaa\/30\/([0-9a-f]+)\/(\d+)$/);
    if (vaa) {
      assert.equal(vaa[1], EMITTER, 'asked under the announcer, left-padded');
      const bytes = signed.get(BigInt(vaa[2]!));
      return bytes ? Response.json({ vaaBytes: bytes.toString('base64') }) : new Response('', { status: 404 });
    }
    if (url.endsWith('/v1/chain/get_table_rows')) {
      const table = JSON.parse(String(init!.body)).table;
      const rows = table === 'routes'
        ? [
            { id: 1, domain: '8453', ext_token: NATIVE.slice(2), optimistic_max: '100000000', min_confirmations: 0, deposits_open: 1, asset_id: '4740165', cap: 0, backing: 0, max_withdrawal: 1 },
            { id: 2, domain: '8453', ext_token: USDC.slice(2), optimistic_max: '0', min_confirmations: 0, deposits_open: 1, asset_id: '1', cap: 0, backing: 0, max_withdrawal: 1 },
          ]
        : [];
      return Response.json({ rows, more: false });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const deposit = (nonce: number): LogToFreeze => ({ key: `d:8453:${nonce}`, kind: 'deposit', ref: nonce, tx: '0xabc', address: VAULT, topic0: TOPICS.deposit });

test('a deposit message decodes at the vault\'s offsets', () => {
  const d = decodeDepositMessage(depositPayload(USDC, 7_000_000n, 9n, 'memo'));
  assert.deepEqual(d, { vault: VAULT, token: USDC, canonical: 7_000_000n, nonce: 9n });
  assert.throws(() => decodeDepositMessage(voidPayload(1n)));
  assert.deepEqual(decodeVoidMessage(voidPayload(5n)), { vault: VAULT, id: 5n });
  assert.throws(() => decodeVoidMessage(Buffer.concat([voidPayload(5n), Buffer.of(0)])));
});

test('only the announcer\'s messages on the core are read', () => {
  const p = depositPayload(NATIVE, 1n, 0n);
  const receipt = {
    blockNumber: '0x5',
    logs: [
      published(10n, p, LEVEL.safe),
      published(11n, p, LEVEL.finalized),
      published(12n, p, LEVEL.finalized, '0x' + '99'.repeat(20)),
      { ...published(13n, p, LEVEL.finalized), address: '0x' + '44'.repeat(20) },
    ],
  };
  const got = announcedIn(receipt, CORE, [ANNOUNCER]);
  assert.deepEqual(got.map((m) => [m.sequence, m.level, m.block]), [[10n, 201, 5], [11n, 1, 5]]);
  assert.equal(got[0]!.emitter, EMITTER);
  // A former announcer, still accepted, counts too.
  assert.equal(announcedIn(receipt, CORE, [ANNOUNCER, '0x' + '99'.repeat(20)]).length, 3);
  assert.ok(got[0]!.payload.equals(p));
});

test('a final block: the finalized message is frozen', async () => {
  const p = depositPayload(NATIVE, 200_000_000n, 0n);
  const receipt = { blockNumber: '0x64', logs: [published(10n, p, LEVEL.safe), published(11n, p, LEVEL.finalized)] };
  signed.set(10n, vaaBytes(10n, LEVEL.safe, p));
  signed.set(11n, vaaBytes(11n, LEVEL.finalized, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 120, 110), testGuardians);
  await prover.matureBelow(130);
  const frozen = await prover.freeze(deposit(0));
  const body = JSON.parse(frozen.body);
  assert.equal(body.strategy, 'wormhole');
  assert.equal(body.level, 'finalized');
  assert.equal(body.sequence, '11');
  assert.deepEqual(body.gateway, ['base.g.alcor', signed.get(11n)!.toString('hex')]);
});

test('final but not signed yet: NotYet', async () => {
  const p = depositPayload(NATIVE, 200_000_000n, 0n);
  const receipt = { blockNumber: '0x64', logs: [published(10n, p, LEVEL.safe), published(11n, p, LEVEL.finalized)] };
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 120, 110), testGuardians);
  await prover.matureBelow(130);
  await assert.rejects(prover.freeze(deposit(0)), NotYet);
});

test('not final, within the route\'s optimistic limit: the safe message is frozen', async () => {
  const p = depositPayload(NATIVE, 50_000_000n, 1n);
  const receipt = { blockNumber: '0x64', logs: [published(20n, p, LEVEL.safe), published(21n, p, LEVEL.finalized)] };
  signed.set(20n, vaaBytes(20n, LEVEL.safe, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 100, 90), testGuardians);
  await prover.matureBelow(130);
  const body = JSON.parse((await prover.freeze(deposit(1))).body);
  assert.equal(body.level, 'safe');
  assert.equal(body.sequence, '20');
});

test('not final, over the optimistic limit: NotYet, the safe VAA untouched', async () => {
  const p = depositPayload(NATIVE, 200_000_000n, 2n);
  const receipt = { blockNumber: '0x64', logs: [published(30n, p, LEVEL.safe), published(31n, p, LEVEL.finalized)] };
  signed.set(30n, vaaBytes(30n, LEVEL.safe, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 100, 90), testGuardians);
  await prover.matureBelow(130);
  await assert.rejects(prover.freeze(deposit(2)), NotYet);
});

test('not final, on a final-only route: NotYet', async () => {
  const p = depositPayload(USDC, 7_000_000n, 3n);
  const receipt = { blockNumber: '0x64', logs: [published(40n, p, LEVEL.safe), published(41n, p, LEVEL.finalized)] };
  signed.set(40n, vaaBytes(40n, LEVEL.safe, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 100, 90), testGuardians);
  await prover.matureBelow(130);
  await assert.rejects(prover.freeze(deposit(3)), NotYet);
});

test('a transaction with two deposits: each frozen from its own messages', async () => {
  const a = depositPayload(NATIVE, 200_000_000n, 4n);
  const b = depositPayload(USDC, 7_000_000n, 5n);
  const receipt = {
    blockNumber: '0x64',
    logs: [published(50n, a, LEVEL.safe), published(51n, a, LEVEL.finalized), published(52n, b, LEVEL.safe), published(53n, b, LEVEL.finalized)],
  };
  for (const [s, p] of [[51n, a], [53n, b]] as const) signed.set(s, vaaBytes(s, LEVEL.finalized, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 120, 110), testGuardians);
  await prover.matureBelow(130);
  assert.equal(JSON.parse((await prover.freeze(deposit(5))).body).sequence, '53');
  assert.equal(JSON.parse((await prover.freeze(deposit(4))).body).sequence, '51');
});

test('a void: only its finalized message, once final', async () => {
  const p = voidPayload(7n);
  const receipt = { blockNumber: '0x64', logs: [published(60n, p, LEVEL.finalized)] };
  signed.set(60n, vaaBytes(60n, LEVEL.finalized, p));
  const v: LogToFreeze = { key: 'v:7', kind: 'void', ref: 7, tx: '0xdef', address: VAULT, topic0: TOPICS.voided };
  const early = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 100, 90), testGuardians);
  await early.matureBelow(130);
  await assert.rejects(early.freeze(v), NotYet);
  const late = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 120, 110), testGuardians);
  await late.matureBelow(130);
  assert.equal(JSON.parse((await late.freeze(v)).body).level, 'finalized');
});

test('a chain without its announcer named is refused at start', () => {
  assert.throws(() => new WormholeProver(cfg, { ...chain, wormhole: { ...chain.wormhole, announcer: undefined } }, 'base.g.alcor'));
});

// Recovery.
const source = { chain, accounts: { lightClient: 'base.g.alcor', gateway: 'base.g.alcor' }, exec: chain.exec };

test('a quiet Base follower upgrades its last safe proof when the block is final', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const follower = new EvmFollower(cfg, store, source);
  const log = deposit(1);
  const p = depositPayload(NATIVE, 50_000_000n, 1n);
  const receipt = { blockNumber: '0x64', logs: [published(20n, p, 201), published(21n, p, 1)] };
  signed.set(20n, vaaBytes(20n, 201, p));
  signed.set(21n, vaaBytes(21n, 1, p));
  const rpc = exec(receipt, 120, 110);
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', rpc, testGuardians);
  const inner = follower as any; // as in evm.test.ts, drive one poll without a network loop
  inner.prover = prover;
  inner.exec = { head: async () => 130 };
  follower.state.at = 130;
  store.upsertTransfer({ key: log.key, ref: 1, direction: 'deposit', status: 'provable',
    domain: '8453', src_block: 100, src_time: 1, src_tx: log.tx });
  store.putProof(log.key, 'deposit', JSON.stringify({ level: 'safe' }));
  await inner.tick();
  assert.equal(JSON.parse(store.getProof(log.key)!.body).level, 'finalized');
});

test('after restart, a previously observed Base void is queued for its refund proof', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  store.upsertTransfer({ key: 'w:7', ref: 7, direction: 'withdrawal', status: 'expired', domain: '8453',
    src_time: 1, src_block: 44, dst_block: 100, dst_tx: '0xabc' });
  const follower = new EvmFollower(cfg, store, source) as any;
  follower.recoverPending();
  assert.equal(follower.awaitingFinality.get('v:7')?.tx, '0xabc');
});

test('a finalized block remains provable when the RPC has no safe tag', async () => {
  const rpc = { rpc: async (_method: string, [tag]: string[]) => {
    if (tag === 'safe') throw new Error('unsupported block tag');
    assert.equal(tag, 'finalized');
    return { number: '0x64' };
  } } as unknown as Exec;
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', rpc, testGuardians);
  assert.equal(await prover.matureBelow(130), 100);
});

test('an offered route can still have a nonzero confirmation deficit', () => {
  const verdict = fastVerdict({ id: 1, depositsOpen: true, optimisticMax: 100n, minConfirmations: 1 }, 10n, 0);
  assert.ok(verdict.offered);
  assert.equal(verdict.left, 1);
});

test('the frozen VAA must agree with the finalized receipt on level and payload', async () => {
  const p = depositPayload(NATIVE, 100n, 5n);
  const receipt = { blockNumber: '0x64', logs: [published(31n, p, 1)] };
  const previous = depositPayload(NATIVE, 99n, 5n);
  signed.set(31n, vaaBytes(31n, 201, previous));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 120, 110), testGuardians);
  await prover.matureBelow(130);
  await assert.rejects(prover.freeze(deposit(5)));
});

test('late discovery can use an eligible safe signature when the final signature is missing', async () => {
  const p = depositPayload(NATIVE, 100n, 1n);
  const receipt = { blockNumber: '0x64', logs: [published(40n, p, 201), published(41n, p, 1)] };
  signed.set(40n, vaaBytes(40n, 201, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 120, 110), testGuardians);
  await prover.matureBelow(130);
  assert.equal(JSON.parse((await prover.freeze(deposit(1))).body).level, 'safe');
});

test('a VAA lookup distinguishes provider failure from universal absence', async () => {
  const endpoints = ['https://empty.test', 'https://down.test'];
  globalThis.fetch = async (url) => new Response('', { status: String(url).includes('empty.test') ? 404 : 503 });
  assert.equal(await fetchVaa(endpoints, 30, EMITTER, 41n), null);
  await assert.rejects(fetchVaa([endpoints[1]!], 30, EMITTER, 41n), /no Wormhole endpoint/);
});

test('different transactions for the same pending nonce use their own receipts', async () => {
  const p = depositPayload(NATIVE, 100n, 1n);
  const first = { blockNumber: '0x64', logs: [published(11n, p, 1)] };
  const next = { blockNumber: '0x65', logs: [published(21n, p, 1)] };
  const rpc = { rpc: async (method: string, [param]: string[]) =>
    method === 'eth_getTransactionReceipt' ? (param === '0xabc' ? first : next) : { number: '0x80' },
  } as unknown as Exec;
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', rpc, testGuardians);
  await prover.matureBelow(130);
  await assert.rejects(prover.freeze(deposit(1)), NotYet);
  signed.set(21n, vaaBytes(21n, 1, p));
  const updated = { ...deposit(1), tx: '0xdef' };
  assert.equal(JSON.parse((await prover.freeze(updated)).body).sequence, '21');
});

test('a message published again is frozen from the repeat, not from the first', async () => {
  const p = depositPayload(NATIVE, 200_000_000n, 9n);
  const receipt = { blockNumber: '0x64', logs: [published(70n, p, LEVEL.safe), published(71n, p, LEVEL.finalized)] };
  signed.set(71n, vaaBytes(71n, LEVEL.finalized, p));
  signed.set(90n, vaaBytes(90n, LEVEL.finalized, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 200, 150), testGuardians);
  await prover.matureBelow(130);
  // The vault's `reannounce`, found on the core in block 140.
  prover.notePublished('d:8453:9', { sequence: 90n, level: LEVEL.finalized, payload: p, emitter: EMITTER, block: 140 });
  // And the deposit's own messages, seen by the same scan: not repeats.
  prover.notePublished('d:8453:9', { sequence: 71n, level: LEVEL.finalized, payload: p, emitter: EMITTER, block: 100 });
  const body = JSON.parse((await prover.freeze(deposit(9))).body);
  assert.equal(body.sequence, '90');
  assert.equal(body.blockNumber, 140);
});

test('a repeat not final yet waits, rather than falling back to the first', async () => {
  const p = depositPayload(NATIVE, 200_000_000n, 10n);
  const receipt = { blockNumber: '0x64', logs: [published(72n, p, LEVEL.finalized)] };
  signed.set(72n, vaaBytes(72n, LEVEL.finalized, p));
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 200, 150), testGuardians);
  await prover.matureBelow(130);
  prover.notePublished('d:8453:10', { sequence: 91n, level: LEVEL.finalized, payload: p, emitter: EMITTER, block: 180 });
  await assert.rejects(prover.freeze(deposit(10)), NotYet);
});

test('a final message nobody signs says how to publish it again', async () => {
  const p = depositPayload(NATIVE, 200_000_000n, 11n);
  const receipt = { blockNumber: '0x64', logs: [published(73n, p, LEVEL.finalized)] };
  const prover = new WormholeProver(cfg, chain, 'base.g.alcor', exec(receipt, 200, 150), testGuardians);
  await prover.matureBelow(130);
  await assert.rejects(prover.freeze(deposit(11)), (err: Error) => err instanceof NotYet && err.message.includes(`reannounce(0x${p.toString('hex')})`));
});

test('a former announcer\'s messages still count while the registry names it', async () => {
  const FORMER = '0x' + '55'.repeat(20);
  const former = { ...chain, wormhole: { ...chain.wormhole, formerAnnouncers: [FORMER] } };
  const p = depositPayload(NATIVE, 200_000_000n, 12n);
  const receipt = { blockNumber: '0x64', logs: [published(5n, p, LEVEL.finalized, FORMER)] };
  const formerEmitter = '00'.repeat(12) + '55'.repeat(20);
  const realFetch2 = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL) => {
    const m = String(input).match(/signed_vaa\/30\/([0-9a-f]+)\/(\d+)$/);
    if (m && m[1] === formerEmitter && m[2] === '5') {
      const body = Buffer.alloc(51);
      body.writeUInt16BE(30, 8);
      Buffer.from(formerEmitter, 'hex').copy(body, 10);
      body.writeBigUInt64BE(5n, 42);
      body[50] = LEVEL.finalized;
      return Response.json({ vaaBytes: signedVaa(Buffer.concat([body, p])).toString('base64') });
    }
    return realFetch2(input as any);
  }) as typeof fetch;
  const prover = new WormholeProver(cfg, former, 'base.g.alcor', exec(receipt, 200, 150), testGuardians);
  await prover.matureBelow(130);
  const body = JSON.parse((await prover.freeze(deposit(12))).body);
  assert.equal(body.emitter, formerEmitter);
});

test('a restart brings back an expired withdrawal\'s refund, and only while it has no proof', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  store.upsertTransfer({ key: 'w:8', ref: 8, direction: 'withdrawal', status: 'expired', domain: '8453', src_time: 1, src_block: 44, dst_block: 101, dst_tx: '0xdef' });
  store.upsertTransfer({ key: 'w:9', ref: 9, direction: 'withdrawal', status: 'expired', domain: '8453', src_time: 1, src_block: 44, dst_block: 102, dst_tx: '0xfed' });
  store.putProof('v:9', 'void', '{}');
  assert.deepEqual(store.pendingVoids(8453).map((r) => r.key), ['w:8']);
});
