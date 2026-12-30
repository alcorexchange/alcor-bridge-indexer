/**
 * NEAR in the registry: its domains, how the environment turns it on, the
 * vault's log lines (a real testnet deposit), and the function calls a wallet
 * sends to settle a withdrawal or walk a handover.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NEAR_ACCOUNT, NEAR_CHAINS, nearByDomain } from '../src/chains/near.ts';
import { relayedDepositEta, claimedWithdrawalEta } from '../src/chains/eta.ts';
import { chainOfDomain, nearChains, type IndexerConfig } from '../services/indexer/config.ts';
import { nearAddress, parseNearLog, type NearDeposit } from '../src/near/logs.ts';
import { CALL_DEPOSIT, CALL_GAS, handoverCalls, INSTALL_DEPOSIT, nearCallOf, proofArg, settleRefusal, settleTerms, submitRootArgs, type NearCall } from '../src/near/withdrawal.ts';
import { uint64ToName } from '../src/proof/pack.ts';
import { Store } from '../services/indexer/db.ts';
import { learnNearName, nearAccountKey } from '../services/indexer/nearVault.ts';
import { nearVaultTxs } from '../src/near/discover.ts';

const MAINNET = '14338890689662875897';
const TESTNET = '15529777497819211366';

test("NEAR's domains are the first eight bytes of each genesis hash, and classify as near", () => {
  const [main, testnet] = NEAR_CHAINS;
  assert.equal(main.domain, MAINNET);
  assert.equal(testnet.domain, TESTNET);
  assert.equal(nearByDomain(MAINNET)?.id, 'near');
  assert.equal(nearByDomain(TESTNET)?.id, 'near-testnet');
  const cfg = { sources: [] } as unknown as IndexerConfig;
  assert.equal(chainOfDomain(cfg, TESTNET)?.kind, 'near');
});

test('NEAR_RPC and NEAR_TESTNET_RPC turn each network on, the tx API defaulting to FastNEAR', () => {
  assert.deepEqual(nearChains({}), []);
  const [t] = nearChains({ NEAR_TESTNET_RPC: 'https://a, https://b' });
  assert.equal(t.chain.id, 'near-testnet');
  assert.deepEqual(t.rpc, ['https://a', 'https://b']);
  assert.equal(t.txApi, 'https://tx.test.fastnear.com');
  const [m] = nearChains({ NEAR_RPC: 'https://m', NEAR_TX_API: 'https://tx.example/' });
  assert.equal(m.chain.id, 'near');
  assert.equal(m.txApi, 'https://tx.example');
});

test("NEAR's timings are seconds both ways, and say they are not measured", () => {
  const near = NEAR_CHAINS[0];
  assert.ok(relayedDepositEta(near).seconds < 60);
  assert.ok(claimedWithdrawalEta(near).seconds < 300);
  assert.equal(relayedDepositEta(near).measured, false);
});

test('account ids: what NEAR accepts, and nothing else', () => {
  const ok = new RegExp(NEAR_ACCOUNT);
  for (const a of ['alice.near', 'vault-1.testnet', 'a1', '0x1111111111111111111111111111111111111111', 'f'.repeat(64)]) {
    assert.ok(ok.test(a), a);
  }
  for (const a of ['A.near', 'a', 'alice..near', '.alice', 'alice.', 'f'.repeat(65)]) assert.ok(!ok.test(a), a);
});

/** A deposit line as contracts/near writes it: borsh of `DepositLog`, hex. */
function depositLine(from: string): string {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
  const u128 = (v: bigint) => Buffer.concat([u64(v & (2n ** 64n - 1n)), u64(v >> 64n)]);
  const str = (t: string) => Buffer.concat([u32(Buffer.byteLength(t)), Buffer.from(t)]);
  const body = Buffer.concat([
    str('NEAR'), str(from), u128(5n * 10n ** 23n), u64(50_000_000n), u64(3769877376213712896n) /* alcor */,
    u64(0n), str(from), u64(0n), u64(0n), str('near staging 1'),
  ]);
  return `alcor:deposit:${body.toString('hex')}`;
}

test('a deposit line decodes to what the vault locked', () => {
  const d = parseNearLog(depositLine('alice.testnet')) as NearDeposit;
  assert.equal(d.kind, 'deposit');
  assert.equal(d.token, 'NEAR');
  assert.equal(d.from, 'alice.testnet');
  assert.equal(d.raw, 5n * 10n ** 23n);
  assert.equal(d.canonical, 50_000_000n);
  assert.equal(uint64ToName(d.telosTo), 'alcor');
  assert.equal(d.nonce, 0n);
  assert.equal(d.refundTo, 'alice.testnet');
  assert.equal(d.memo.toString(), 'near staging 1');
});

test('the other lines decode, and anything else is not the vault’s', () => {
  const le = (v: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b.toString('hex'); };
  const str = (s: string) => { const b = Buffer.alloc(4); b.writeUInt32LE(s.length); return b.toString('hex') + Buffer.from(s).toString('hex'); };
  assert.deepEqual(parseNearLog(`alcor:voided:${le(9n)}`), { kind: 'voided', id: 9n });
  assert.deepEqual(parseNearLog(`alcor:released:${le(9n)}${str('bob.near')}${le(5n)}${le(1n)}`),
    { kind: 'released', id: 9n, recipient: 'bob.near', amount: 5n, fee: 1n });
  assert.deepEqual(parseNearLog(`alcor:release_failed:${le(9n)}`), { kind: 'release_failed', id: 9n });
  assert.equal(parseNearLog('EVENT_JSON:{}'), undefined);
  assert.throws(() => parseNearLog(`alcor:voided:${le(9n)}00`), /trailing bytes/);
});

test('every NEAR account is sha256 of its id on Telos', () => {
  assert.equal(nearAddress('NEAR'), 'a9fb8458da311aee6519d6ae4cee1b5265cce0f7a240282992fddf1cd9135796'); // printf NEAR | shasum -a 256
  assert.match(nearAddress('vault-1.testnet'), /^[0-9a-f]{64}$/);
});

const submitRoot = {
  finality: {
    majorVersion: 1, minorVersion: 0, activeGeneration: 197, lastPendingGeneration: 198,
    finalityMroot: '0x' + '01'.repeat(32), lastPendingPolicyDigest: '0x' + '02'.repeat(32), lastPendingPolicyStart: 5,
    reversibleBlocksMroot: '0x' + '03'.repeat(32), qcClaimBlockNum: 6, qcClaimFinalityDigest: '0x' + '04'.repeat(32),
    qcClaimTimestamp: 7, timestamp: 8, baseDigest: '0x' + '05'.repeat(32),
  },
  claimed: {
    majorVersion: 1, minorVersion: 0, activeGeneration: 197, lastPendingGeneration: 197,
    finalityMroot: '0x' + '0a'.repeat(32), lastPendingPolicyDigest: '0x' + '02'.repeat(32), lastPendingPolicyStart: 5,
    reversibleBlocksMroot: '0x' + '03'.repeat(32), qcClaimBlockNum: 4, qcClaimFinalityDigest: '0x' + '04'.repeat(32),
    qcClaimTimestamp: 6, timestamp: 7, baseDigest: '0x' + '05'.repeat(32),
  },
  bits: '0xff',
  signature: '0x' + '00'.repeat(256),
  policyKeys: ['0x' + 'aa'.repeat(32)],
  pending: { policy: '0xabcd', bits: '0x01', signature: '0x' + '00'.repeat(256) },
} as any;

const artifact = {
  vault: '0x' + '11'.repeat(32),
  release: {
    id: '1', domain: TESTNET, token: '0x' + '22'.repeat(32), recipient: '0x' + '33'.repeat(32),
    amount: '5', deadline: '9', fee: '0', memo: '0x',
    recvSequence: '7', witness: '0x' + '44'.repeat(32), actionSiblings: [], actionPath: '0',
    majorVersion: 1, minorVersion: 0, blockNum: 10, timestamp: 11, parentTimestamp: 12,
    finalityDigest: '0x' + '55'.repeat(32), treeSiblings: ['0x' + '66'.repeat(32)], treePath: '1',
  },
};

test('the settling calls\' arguments: the proof and the root as the vault takes them', () => {
  const release = nearCallOf('v.testnet', 'release', { proof: proofArg(artifact), token: 'NEAR', recipient: null });
  assert.equal(release.deposit, CALL_DEPOSIT);
  assert.equal(release.gas, CALL_GAS);
  const proof = (release.args as any).proof;
  assert.equal(proof.recv_sequence, '7');
  assert.deepEqual(proof.tree_left, [true]);
  // the wdlog data in the 32-byte shape: id, domain, then vault/token/recipient each with a length of 32
  const data = Buffer.from(proof.data, 'base64');
  assert.equal(data.readBigUInt64LE(8).toString(), TESTNET);
  assert.equal(data[16], 32);
  const root = submitRootArgs(submitRoot) as any;
  assert.equal(root.finality.active_generation, 197);
  assert.equal(root.finality.finality_mroot, Buffer.alloc(32, 1).toString('base64'));
  assert.equal(root.claimed.finality_mroot, Buffer.alloc(32, 10).toString('base64'));
  assert.equal(root.claimed.qc_claim_block_num, 4);
  assert.equal(Buffer.from(root.signature, 'base64').length, 192);
  assert.equal(root.pending_policy, Buffer.from('abcd', 'hex').toString('base64'));
});

test('settleRefusal: only walk, keys, the root and one release or expire, to the vault, at most what nearCallOf attaches', () => {
  const c = (method: string, over: Partial<NearCall> = {}): NearCall => ({ ...nearCallOf('v.near', method, {}), ...over });
  const ok = (calls: NearCall[]) => assert.equal(settleRefusal('v.near', calls), null, calls.map((x) => x.method).join());
  const no = (calls: NearCall[], why: RegExp) => assert.match(settleRefusal('v.near', calls) ?? '', why);
  ok([c('release')]);
  ok([c('expire')]);
  ok([c('submit_root'), c('release')]);
  ok([c('register_key'), c('register_key'), c('submit_root'), c('release')]);
  ok([c('submit_root'), c('install_policy'), c('register_key'), c('submit_root'), c('install_policy'), c('submit_root'), c('release')]);
  no([], /0 calls/);
  // The operator's NEAR sent into a deposit for someone else
  no([c('deposit_near', { deposit: String(2n * 10n ** 24n) }), c('submit_root'), c('release')], /deposit_near, not one/);
  no([c('claim_fee'), c('release')], /claim_fee/);
  no([c('release'), c('release')], /not walk, keys, root/);
  no([c('release'), c('submit_root')], /not walk, keys, root/);
  no([c('install_policy'), c('release')], /not walk, keys, root/);
  no([c('submit_root'), c('submit_root'), c('release')], /not walk, keys, root/);
  no([c('submit_root', { contract: 'other.near' }), c('release')], /to other.near/);
  no([c('submit_root', { deposit: String(BigInt(CALL_DEPOSIT) + 1n) }), c('release')], /attaches/);
  no([c('submit_root', { deposit: '-1' }), c('release')], /attaches/);
  no([c('submit_root', { gas: String(BigInt(CALL_GAS) + 1n) }), c('release')], /gas/);
  no(Array.from({ length: 70 }, () => c('register_key')).concat([c('release')]), /71 calls/);
  assert.equal(c('install_policy').deposit, INSTALL_DEPOSIT);
});

test('a handover walks as submit_root then install_policy with its bytes', () => {
  const [root, install] = handoverCalls('v.testnet', submitRoot);
  assert.equal(root.method, 'submit_root');
  assert.equal(install.method, 'install_policy');
  assert.deepEqual(install.args, { packed: Buffer.from('abcd', 'hex').toString('base64') });
});

test('settleTerms: the proof pays out the withdrawal asked for, on the vault and domain, with its token and recipient', () => {
  const vault = 'alcor-bridge.near';
  const of = (over: Record<string, string> = {}) => ({
    ...artifact, vault: `0x${nearAddress(vault)}`,
    release: { ...artifact.release, token: `0x${nearAddress('usdc.near')}`, recipient: `0x${nearAddress('bob.near')}`, ...over },
  });
  const release = (a: any, args: Record<string, unknown> = {}) =>
    [nearCallOf(vault, 'release', { proof: proofArg(a), token: 'usdc.near', recipient: null, ...args })];
  const terms = { vault, domain: TESTNET, key: 'w:1' };
  assert.equal((settleTerms(terms, release(of())) as any).id, 1n);
  assert.equal((settleTerms(terms, release(of(), { recipient: 'bob.near' })) as any).id, 1n);
  assert.match(settleTerms({ ...terms, key: 'w:2' }, release(of())) as string, /settles w:1, not w:2/);
  assert.match(settleTerms({ ...terms, domain: '1' }, release(of())) as string, /domain/);
  assert.match(settleTerms({ ...terms, vault: 'other.near' }, release(of())) as string, /not the vault other.near/);
  assert.match(settleTerms(terms, release({ ...of(), vault: `0x${nearAddress('other.near')}` })) as string, /vault 0x/);
  assert.match(settleTerms(terms, release(of(), { token: 'usdt.near' })) as string, /names token usdt.near/);
  assert.match(settleTerms(terms, release(of(), { recipient: 'mallory.near' })) as string, /names recipient mallory.near/);
  const expire = [nearCallOf(vault, 'expire', { proof: proofArg(of()) })];
  assert.equal((settleTerms(terms, expire) as any).id, 1n);
});

test('learnNearName: a NEAR withdrawal\'s memo names its account for every later one to the same hash, only when the hash matches', () => {
  const store = new Store(':memory:');
  const mainnet = NEAR_CHAINS.find((c) => c.network === 'mainnet')!.domain;
  const hex = (t: string) => `0x${Buffer.from(t).toString('hex')}`;
  const alice = `0x${nearAddress('alice.near')}`;
  learnNearName(store, { domain: mainnet, recipient: alice, memo: hex('mallory.near') });
  assert.equal(store.getMeta(nearAccountKey(alice)), undefined, 'a name that does not hash to the recipient is not taken');
  learnNearName(store, { domain: '56', recipient: alice, memo: hex('alice.near') });
  assert.equal(store.getMeta(nearAccountKey(alice)), undefined, 'only a withdrawal to NEAR');
  learnNearName(store, { domain: mainnet, recipient: alice.toUpperCase().replace('0X', '0x'), memo: hex('alice.near') });
  assert.equal(store.getMeta(nearAccountKey(alice)), 'alice.near');
  learnNearName(store, { domain: mainnet, recipient: alice, memo: '0x' });
  assert.equal(store.getMeta(nearAccountKey(alice)), 'alice.near', 'one without a memo keeps what was learnt');
});

test("nearRpc: the chain's answer (no such account) wins over a later endpoint's fault", async () => {
  const { nearRpc } = await import('../src/near/rpc.ts');
  const real = globalThis.fetch;
  const unknown = { name: 'HANDLER_ERROR', cause: { name: 'UNKNOWN_ACCOUNT' }, code: -32000 };
  globalThis.fetch = (async (url: string) => {
    if (url.includes('answers')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: unknown }));
    if (url.includes('limited')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -429, message: 'Rate limits exceeded' } }));
    return new Response('Request limit exceeded');
  }) as typeof fetch;
  try {
    await assert.rejects(nearRpc(['https://limited', 'https://answers', 'https://text'], 'query', {}), /UNKNOWN_ACCOUNT/);
    await assert.rejects(nearRpc(['https://limited', 'https://text'], 'query', {}), /not valid JSON/);
  } finally {
    globalThis.fetch = real;
  }
});

test('nearRpc: endpoints take turns; a rate limit parks the endpoint, a refused method only that method', async () => {
  const { nearRpc } = await import('../src/near/rpc.ts');
  const real = globalThis.fetch;
  const asked: string[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const { method } = JSON.parse(init.body);
    asked.push(`${new URL(url).hostname} ${method}`);
    if (url.includes('throttled')) return new Response(JSON.stringify({ error: { code: -429, message: 'Rate limits exceeded' } }), { status: 429 });
    if (url.includes('basic') && method === 'next_light_client_block') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'method is not available', code: -32601 } }), { status: 400 });
    }
    return ok(method);
  }) as typeof fetch;
  try {
    const urls = ['https://a', 'https://b', 'https://throttled', 'https://basic'];
    // Four calls, each starting one endpoint further: every endpoint goes first once.
    for (let i = 0; i < 4; i++) assert.equal(await nearRpc(urls, 'block', {}), 'block');
    assert.deepEqual(asked.slice(0, 2), ['a block', 'b block']);
    assert.ok(asked.includes('throttled block') && asked.includes('basic block'));
    const before = asked.length;
    for (let i = 0; i < 6; i++) await nearRpc(urls, 'block', {});
    assert.ok(!asked.slice(before).includes('throttled block'), 'a rate-limited endpoint sits out');
    asked.length = 0;
    for (let i = 0; i < 6; i++) assert.equal(await nearRpc(urls, 'next_light_client_block', {}), 'next_light_client_block');
    assert.equal(asked.filter((a) => a === 'basic next_light_client_block').length, 1, 'refused once, then left out of that method');
    asked.length = 0;
    for (let i = 0; i < 3; i++) await nearRpc(urls, 'block', {});
    assert.ok(asked.includes('basic block'), 'but still asked for the methods it serves');
  } finally {
    globalThis.fetch = real;
  }
});

test('nearRpc: when no endpoint answers, every one says why — no keys in it', async () => {
  const { nearRpc } = await import('../src/near/rpc.ts');
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (url.includes('fast')) return new Response(JSON.stringify({ error: { code: -429, message: 'Rate limits exceeded' } }), { status: 429 });
    return new Response(JSON.stringify({ message: 'Request timeout on the free plan, please upgrade to paid plan', code: 30 }).replace('{', '{"error":{') + '}');
  }) as typeof fetch;
  try {
    const err = await nearRpc(['https://fast', 'https://lb.drpc.live/near/0123456789abcdefghijKLMNOP'], 'send_tx', {}).catch((e) => e);
    assert.match(err.message, /fast.*Rate limits exceeded/);
    assert.match(err.message, /lb\.drpc\.live\/near\/….*free plan/);
    assert.doesNotMatch(err.message, /0123456789abcdefghij/);
  } finally {
    globalThis.fetch = real;
  }
});

test('a void is found whichever way its receipt succeeded, and not in one that failed', async (t) => {
  const voided = (id: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(id)); return `alcor:voided:${b.toString('hex')}`; };
  const receipt = (id: number, status: unknown, executor = 'vault.near') => ({ id: `r${id}`, block_hash: 'b', outcome: { executor_id: executor, status, logs: [voided(id)] } });
  const answers: Record<string, unknown> = {
    '/v0/account': { account_txs: [{ transaction_hash: 'h', tx_block_height: 5 }] },
    '/v0/transactions': { transactions: [{ transaction: { hash: 'h', signer_id: 'stranger.near' } }] },
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: { body: string }) => {
    const path = Object.keys(answers).find((p) => String(url).endsWith(p));
    if (path) return new Response(JSON.stringify(answers[path]));
    const result = JSON.parse(init.body).method === 'block'
      ? { header: { height: 6, timestamp_nanosec: '7000000000' } }
      : { receipts_outcome: [
        receipt(1, { SuccessValue: '' }),
        receipt(2, { SuccessReceiptId: 'r9' }), // `expire` and `release` in one batch
        receipt(3, { Failure: {} }),
        receipt(4, { SuccessReceiptId: 'r9' }, 'other.near'),
      ] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  });
  const ids: string[] = [];
  for await (const tx of nearVaultTxs({ rpc: ['https://rpc.void'], txApi: 'https://tx.void' }, 'vault.near', 1, 9)) ids.push(...tx.logs.map((l) => String((l.log as { id: bigint }).id)));
  assert.deepEqual(ids, ['1', '2']);
});
