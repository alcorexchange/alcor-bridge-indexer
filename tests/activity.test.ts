/**
 * The activity feed: one entry per transfer as a person sees it, hop legs and
 * bounce-backs folded in, and sums that count each transfer once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { activities, activityOf, feed, partyOf, summary, type ActivityContext } from '../services/indexer/activity.ts';
import { Store, depositKey, withdrawalKey } from '../services/indexer/db.ts';
import type { ProgressContext } from '../services/indexer/progress.ts';
import { decimalAmount, decimalUnits } from '../src/units.ts';
import { antelopeDepositEta, antelopeWithdrawalEta } from '../src/chains/eta.ts';
import { antelopeById } from '../src/chains/antelope.ts';
import { chainKind } from '../services/indexer/api/cache.ts';
import { rememberSwapQuotes } from '../services/indexer/swapQuotes.ts';

const waxChain = antelopeById('wax')!;

const HOP = 'hop.alcor';
const WAX = '1181148696416462999';
const USDC_ETH = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const USDC_WAX = 'usdc-on-wax';
const USER = '0x' + 'ab'.repeat(20);
const DAY = 24 * 3600;
const NOW = Date.parse('2026-10-07T12:00:00Z') / 1000;

const progress: ProgressContext = {
  now: NOW,
  evmHead: () => undefined,
  route: () => undefined,
  chainName: (d) => (d === '1' ? 'Ethereum' : d === WAX ? 'WAX' : 'the far chain'),
  relayerProves: (d) => d === WAX,
  relayerDelivers: (d) => d === WAX,
  depositEta: (d) => (d === WAX ? antelopeDepositEta(waxChain) : null),
  withdrawalEta: (d) => (d === WAX ? antelopeWithdrawalEta(waxChain) : null),
  hold: () => null,
};

const ctx: ActivityContext = {
  hop: HOP,
  chainOf: (d) => (d === '1' ? 'mainnet' : d === WAX ? 'wax' : null),
  asset: (token) => (token === USDC_ETH || token === USDC_WAX ? { symbol: 'USDC', precision: 6 } : undefined),
  progress,
};

const kind = (c: string | null) => (c === 'mainnet' ? 'outside' : c === 'telos' || c === 'wax' ? 'antelope' : null);

/** Ethereum -> Telos -> WAX: deposit 30 to the hop, carried on as withdrawal 7. */
function hopEthToWax(store: Store, at: number, legStatus: 'burned' | 'released') {
  const dKey = depositKey(1, 30);
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 30, status: 'forwarded', account: HOP, evm_address: USER, token: USDC_ETH,
    domain: '1', amount: '44125906000', memo: `${WAX}:alice.wam|1:${USER}`, src_block: 100, src_time: at, src_tx: '0xsrc',
  });
  store.putHop({
    id: 7, prev: null, deposit: dKey, quantity: '44125.906000 USDC', to_domain: WAX, to_recipient: 'alice.wam',
    back_domain: '1', back_recipient: USER, tx: 'tbind', block: 200, at: at + 60,
  });
  store.upsertTransfer({
    key: withdrawalKey(7), direction: 'withdrawal', ref: 7, status: legStatus, account: HOP, evm_address: 'alice.wam',
    token: USDC_WAX, domain: WAX, amount: '44125906000', src_block: 200, src_time: at + 60, src_tx: 'tbind',
    ...(legStatus === 'released' ? { dst_time: at + 300, dst_tx: 'twax' } : {}),
  });
  return dKey;
}

test('a hop is one transfer keyed by its deposit, and its leg is not a transfer of its own', () => {
  const store = new Store(':memory:');
  const key = hopEthToWax(store, NOW - 600, 'released');
  const all = activities(store, ctx);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0], {
    key,
    kind: 'hop',
    from: { chain: 'mainnet', address: USER },
    to: { chain: 'wax', recipient: 'alice.wam' },
    asset: { symbol: 'USDC', precision: 6 },
    amount: '44125.906',
    sent: '44125.906',
    state: 'delivered',
    waitingOn: null,
    stage: 'Arrived on WAX',
    percent: 100,
    exact: true,
    etaAt: null,
    startedAt: NOW - 600,
    finishedAt: NOW - 300,
    srcTx: '0xsrc',
    dstTx: 'twax',
  });
});

test('a hop whose leg waits for a release on Ethereum needs the user', () => {
  const store = new Store(':memory:');
  const dKey = depositKey(WAX, 28);
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 28, status: 'forwarded', account: HOP, evm_address: 'zr1ko.c.wam',
    token: USDC_WAX, domain: WAX, amount: '5000000', src_block: 1, src_time: NOW - 900,
  });
  store.putHop({
    id: 53, prev: null, deposit: dKey, quantity: '5.000000 USDC', to_domain: '1', to_recipient: USER,
    back_domain: WAX, back_recipient: 'zr1ko.c.wam', tx: 'tb', block: 2, at: NOW - 800,
  });
  store.upsertTransfer({
    key: withdrawalKey(53), direction: 'withdrawal', ref: 53, status: 'provable', account: HOP, evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 2, src_time: NOW - 800,
  });
  const [a] = activities(store, ctx);
  assert.equal(a.key, dKey);
  assert.equal(a.state, 'action_needed');
  assert.equal(a.waitingOn, 'user');
  assert.equal(a.stage, 'Ready to claim on Ethereum');
  assert.equal(a.finishedAt, null);
  assert.equal(a.dstTx, null);
});

test('direct transfers keep their own keys and read from the sender to the recipient', () => {
  const store = new Store(':memory:');
  store.upsertTransfer({
    key: depositKey(1, 1), direction: 'deposit', ref: 1, status: 'credited', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 1, src_time: NOW - 100, dst_time: NOW - 50, dst_tx: 'tc',
  });
  store.upsertTransfer({
    key: withdrawalKey(2), direction: 'withdrawal', ref: 2, status: 'provable', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1500000', src_block: 2, src_time: NOW - 10,
  });
  const [w, d] = activities(store, ctx);
  assert.deepEqual([w.key, w.kind, w.state, w.from, w.to, w.amount], [
    'w:2', 'direct', 'action_needed', { chain: 'telos', address: 'bob' }, { chain: 'mainnet', recipient: USER }, '1.5',
  ]);
  assert.deepEqual([d.key, d.state, d.from, d.to, d.finishedAt, d.dstTx], [
    'd:1:1', 'delivered', { chain: 'mainnet', address: USER }, { chain: 'telos', recipient: 'bob' }, NOW - 50, 'tc',
  ]);
});

test('a deposit a courier forward made says what was sent to the address; any other, what crossed', () => {
  const store = new Store(':memory:');
  const TON = '1703391080095596199';
  const tonCtx: ActivityContext = { ...ctx, asset: (token) => (token === 'gram' ? { symbol: 'GRAM', precision: 9 } : ctx.asset(token, null)) };
  // The forward is read before its deposit (the indexer is behind the courier), and after it.
  store.putForward({ domain: '1', tx: '0xfwd', symbol: 'USDC', sent: '6000000', at: NOW - 100 });
  store.upsertTransfer({
    key: depositKey(1, 1), direction: 'deposit', ref: 1, status: 'seen', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5994120', src_block: 1, src_time: NOW - 90, src_tx: '0xfwd',
  });
  store.upsertTransfer({
    key: depositKey(TON, 2), direction: 'deposit', ref: 2, status: 'seen', account: 'bob', evm_address: USER,
    token: 'gram', domain: TON, amount: '4980000000', src_block: 1, src_time: NOW - 80, src_tx: 'vaulttx', src_trace: 'wallettx',
  });
  store.upsertTransfer({
    key: depositKey(1, 3), direction: 'deposit', ref: 3, status: 'seen', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 1, src_time: NOW - 70, src_tx: '0xwallet',
  });
  const told: string[] = [];
  store.onChange((key) => told.push(key));
  // On TON the forward is known by its trace, not by the vault's transaction.
  assert.equal(store.putForward({ domain: TON, tx: 'wallettx', symbol: 'GRAM', sent: '5000000000', at: NOW - 85 }), true);
  assert.equal(store.putForward({ domain: TON, tx: 'wallettx', symbol: 'GRAM', sent: '5000000000', at: NOW - 85 }), false);
  assert.deepEqual(told, [depositKey(TON, 2)]);
  // Counted again by the courier: the transfer says so, and is told.
  assert.equal(store.putForward({ domain: TON, tx: 'wallettx', symbol: 'GRAM', sent: '5000000001', at: NOW - 85 }), true);
  assert.equal(store.putForward({ domain: TON, tx: 'wallettx', symbol: 'GRAM', sent: '5000000000', at: NOW - 85 }), true);
  assert.deepEqual(told, [depositKey(TON, 2), depositKey(TON, 2), depositKey(TON, 2)]);

  const byKey = new Map(activities(store, tonCtx).map((a) => [a.key, a]));
  assert.deepEqual([byKey.get('d:1:1')!.amount, byKey.get('d:1:1')!.sent], ['5.99412', '6']);
  assert.deepEqual([byKey.get(`d:${TON}:2`)!.amount, byKey.get(`d:${TON}:2`)!.sent], ['4.98', '5']);
  assert.deepEqual([byKey.get('d:1:3')!.amount, byKey.get('d:1:3')!.sent], ['5', '5']);
});

test('a party is found in any form of its address, and at the end its role asks', () => {
  const store = new Store(':memory:');
  const tonHex = '0x' + '35f5af9bc4e525499c8930a24cdb7c5f2eea36c5bdc0a48846dd03d8509075c7';
  store.upsertTransfer({
    key: withdrawalKey(1), direction: 'withdrawal', ref: 1, status: 'provable', account: 'bob', evm_address: tonHex,
    token: USDC_ETH, domain: '1', amount: '1000000', src_block: 1, src_time: NOW - 20,
  });
  store.upsertTransfer({
    key: depositKey(1, 2), direction: 'deposit', ref: 2, status: 'seen', account: 'bob', evm_address: tonHex,
    token: USDC_ETH, domain: '1', amount: '1000000', src_block: 1, src_time: NOW - 10,
  });
  const all = activities(store, ctx);
  const keys = (party: string, role?: 'sender' | 'recipient') => feed(all, { party, role }, 25).items.map((a) => a.key);
  for (const form of ['EQA19a-bxOUlSZyJMKJM23xfLuo2xb3ApIhG3QPYUJB1x6Il', `0:${tonHex.slice(2).toUpperCase()}`, tonHex]) {
    assert.deepEqual(keys(form), ['d:1:2', 'w:1'], form);
  }
  assert.deepEqual(keys(tonHex, 'recipient'), ['w:1']);
  assert.deepEqual(keys(tonHex, 'sender'), ['d:1:2']);
  assert.throws(() => keys('Ef8zMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM0vF'), /basechain/);
});

test('a swap on the way names the token it buys from its memo, before it swaps', async () => {
  const { boughtBy } = await import('../services/indexer/activity.ts');
  assert.deepEqual(boughtBy(undefined, `1703391080095596199:0x${'1'.repeat(64)}|0.000000000 GRAM@wrap.alcor|market|56:${USER}`), { symbol: 'GRAM', contract: 'wrap.alcor' });
  assert.deepEqual(boughtBy(undefined, 'bob|12.5000 TLOS@wrap.alcor|1790000000'), { symbol: 'TLOS', contract: 'wrap.alcor' });
  assert.equal(boughtBy(undefined, 'bob'), undefined);
  assert.equal(boughtBy(undefined, null), undefined);
});

test('a refused deposit and the withdrawal sending it back are one returned transfer', () => {
  const store = new Store(':memory:');
  store.upsertTransfer({
    key: depositKey(1, 4), direction: 'deposit', ref: 4, status: 'bounced', account: 'nobody', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 1, src_time: NOW - 5000, dst_tx: 'tback',
  });
  store.upsertTransfer({
    key: withdrawalKey(9), direction: 'withdrawal', ref: 9, status: 'released', account: 'bridge.alcor', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 5, src_time: NOW - 3600, src_tx: 'tback',
    dst_time: NOW - 1000, dst_tx: '0xrefund',
  });
  const all = activities(store, ctx);
  assert.equal(all.length, 1);
  assert.deepEqual([all[0].key, all[0].state, all[0].finishedAt, all[0].dstTx], ['d:1:4', 'returned', NOW - 1000, '0xrefund']);
});

test('any key of a transfer finds that transfer, as the feed shows it', () => {
  const store = new Store(':memory:');
  const hop = hopEthToWax(store, NOW - 600, 'burned');
  store.upsertTransfer({
    key: depositKey(1, 4), direction: 'deposit', ref: 4, status: 'bounced', account: 'nobody', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 1, src_time: NOW - 5000, dst_tx: 'tback',
  });
  store.upsertTransfer({
    key: withdrawalKey(9), direction: 'withdrawal', ref: 9, status: 'expired', account: 'bridge.alcor', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 5, src_time: NOW - 3600, src_tx: 'tback',
  });
  store.upsertTransfer({
    key: withdrawalKey(2), direction: 'withdrawal', ref: 2, status: 'provable', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1500000', src_block: 2, src_time: NOW - 10,
  });
  // A leg of the hop account with no journey behind it: left out of the feed, and so here.
  store.upsertTransfer({
    key: withdrawalKey(11), direction: 'withdrawal', ref: 11, status: 'burned', account: HOP, evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1000000', src_block: 3, src_time: NOW - 20,
  });

  const byKey = new Map(activities(store, ctx).map((a) => [a.key, a]));
  const cases: [string, string | undefined][] = [
    [hop, hop], [withdrawalKey(7), hop],
    ['d:1:4', 'd:1:4'], [withdrawalKey(9), 'd:1:4'], ['v:9', 'd:1:4'],
    [withdrawalKey(2), 'w:2'],
    [withdrawalKey(11), undefined], ['w:404', undefined],
  ];
  for (const [key, owner] of cases) {
    assert.deepEqual(activityOf(store, key, ctx), owner === undefined ? undefined : byKey.get(owner), key);
  }
});

test('the summary counts a hop once, by its ends, and moves no total for what came back', () => {
  const store = new Store(':memory:');
  hopEthToWax(store, NOW - 600, 'released');
  // Telos -> WAX: between two Antelope chains, counted and not a flow.
  store.upsertTransfer({
    key: withdrawalKey(20), direction: 'withdrawal', ref: 20, status: 'released', account: 'bob', evm_address: 'bob.wam',
    token: USDC_WAX, domain: WAX, amount: '7000000', src_block: 3, src_time: NOW - 2 * DAY, dst_time: NOW - 2 * DAY + 90,
  });
  // Telos -> Ethereum, delivered: out of Antelope.
  store.upsertTransfer({
    key: withdrawalKey(21), direction: 'withdrawal', ref: 21, status: 'released', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '2000000', src_block: 4, src_time: NOW - 2 * DAY, dst_time: NOW - 2 * DAY + 1800,
  });
  // Telos -> Ethereum, rolled back: a transfer, no volume.
  store.upsertTransfer({
    key: withdrawalKey(22), direction: 'withdrawal', ref: 22, status: 'refunded', account: 'carol', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '9000000', src_block: 5, src_time: NOW - 40 * DAY, refund_tx: 'tr',
  });

  const all = activities(store, ctx);
  const s = summary(all, 'all', NOW, kind);
  assert.equal(s.transfers, 4);
  assert.equal(s.since, null);
  assert.equal(s.wallets, 3); // USER, bob, carol
  assert.deepEqual(s.byState, { in_progress: 0, action_needed: 0, delivered: 3, returned: 1 });
  assert.deepEqual(s.assets, [
    { symbol: 'USDC', precision: 6, transfers: 4, toAntelope: '44125.906', fromAntelope: '2', net: '44123.906' },
  ]);
  assert.deepEqual(s.duration, { median: 300, p90: 1800 });
  assert.deepEqual(
    s.routes.map((r) => [r.from, r.to, r.transfers, r.amounts]),
    [
      ['telos', 'mainnet', 2, [{ symbol: 'USDC', amount: '2' }]],
      ['mainnet', 'wax', 1, [{ symbol: 'USDC', amount: '44125.906' }]],
      ['telos', 'wax', 1, [{ symbol: 'USDC', amount: '7' }]],
    ],
  );
  // Every day from the first transfer to today, empty ones included.
  assert.equal(s.daily.length, 41);
  assert.deepEqual(s.daily.at(-1), { day: '2026-10-07', transfers: 1, amounts: [{ symbol: 'USDC', amount: '44125.906' }] });
  assert.deepEqual(s.daily.at(-2), { day: '2026-10-06', transfers: 0, amounts: [] });

  const week = summary(all, '7d', NOW, kind);
  assert.equal(week.since, NOW - 7 * DAY);
  assert.equal(week.transfers, 3);
  assert.equal(week.daily.length, 8);
  assert.equal(summary([], '24h', NOW, kind).duration, null);
});

test('Sui, NEAR and TON are outside Antelope, as the EVM chains are', () => {
  for (const c of ['mainnet', 'bsc', 'polygon', 'sui', 'near', 'ton']) assert.equal(chainKind(c), 'outside', c);
  for (const c of ['telos', 'wax', 'xpr', 'vaulta']) assert.equal(chainKind(c), 'antelope', c);
  assert.equal(chainKind('nowhere'), null);
  assert.equal(chainKind(null), null);
});

test('the feed pages by cursor and finds a party at either end', () => {
  const store = new Store(':memory:');
  for (let i = 1; i <= 5; i++) {
    store.upsertTransfer({
      key: depositKey(1, i), direction: 'deposit', ref: i, status: 'credited', account: `acct${i}`,
      evm_address: i % 2 ? USER : '0x' + 'cd'.repeat(20), token: USDC_ETH, domain: '1', amount: '5000000',
      src_block: i, src_time: NOW - 100 * i,
    });
  }
  hopEthToWax(store, NOW - 50, 'burned'); // USER again, as the sender
  const all = activities(store, ctx);

  const first = feed(all, {}, 4);
  assert.deepEqual(first.items.map((a) => a.key), ['d:1:30', 'd:1:1', 'd:1:2', 'd:1:3']);
  const second = feed(all, {}, 4, first.cursor!);
  assert.deepEqual(second.items.map((a) => a.key), ['d:1:4', 'd:1:5']);
  assert.equal(second.cursor, null);

  // As the sender, and as the recipient over there.
  assert.deepEqual(
    feed(all, { party: USER.toUpperCase().replace('0X', '0x') }, 25).items.map((a) => a.key),
    ['d:1:30', 'd:1:1', 'd:1:3', 'd:1:5'],
  );
  assert.deepEqual(feed(all, { party: 'alice.wam' }, 25).items.map((a) => a.kind), ['hop']);
  assert.deepEqual(feed(all, { party: 'acct2' }, 25).items.map((a) => a.key), ['d:1:2']);

  // The start of a name is enough; the middle of one is not.
  assert.deepEqual(feed(all, { party: ' ALI ' }, 25).items.map((a) => a.kind), ['hop']);
  assert.deepEqual(
    feed(all, { party: USER.slice(0, 8) }, 25).items.map((a) => a.key),
    ['d:1:30', 'd:1:1', 'd:1:3', 'd:1:5'],
  );
  assert.equal(feed(all, { party: 'ice.wam' }, 25).items.length, 0);
  assert.equal(feed(all, { chain: 'wax' }, 25).items.length, 1);
  assert.equal(feed(all, { state: 'in_progress' }, 25).items.length, 1);
  assert.equal(feed(all, { asset: 'usdc' }, 25).items.length, 6);
  assert.throws(() => feed(all, {}, 4, 'garbage'), /cursor/);
});

test('decimal amounts are exact both ways', () => {
  assert.equal(decimalAmount('2259027309', 6), '2259.027309');
  assert.equal(decimalAmount(-500000n, 6), '-0.5');
  assert.equal(decimalUnits('2259.027309', 6), 2259027309n);
  assert.equal(decimalUnits('-0.5', 6), -500000n);
  assert.equal(decimalUnits('20', 8), 2000000000n);
  assert.throws(() => decimalUnits('1.1234567', 6));
});

/**
 * WAX -> Telos -> Ethereum through an order: deposit 139 is paid to bridgeroute,
 * whose order swaps it on Telos and, ending, has the hop contract open
 * withdrawal 443 to the far chain — a hop no deposit to the hop contract started.
 */
function orderWaxToEth(store: Store, at: number, legStatus: 'provable' | 'released', withOrder = true) {
  const dKey = depositKey(WAX, 139);
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 139, status: 'forwarded', account: 'route.alcor', evm_address: 'n.iqo.c.wam',
    token: USDC_WAX, domain: WAX, amount: '13000000', memo: `1:${USER}|12.9 USDC@wrap.alcor|${at + 1800}|${WAX}:n.iqo.c.wam`,
    src_block: 1, src_time: at, src_tx: 'twax', dst_time: at + 60, dst_tx: 'tforward',
  });
  if (withOrder) {
    store.putSwapOpened({
      chain: 'telos', id: 2, payout_tx: 'tforward', recipient: `1:${USER}`, back: `${WAX}:n.iqo.c.wam`,
      input: '13.000000 USDC@wrap.alcor', least: '12.900000 USDC@wrap.alcor', deadline: at + 1800, opened_at: at + 60,
    });
    store.putSwapClosed({ chain: 'telos', id: 2, outcome: 'swapped', paid: [{ to: `1:${USER}`, asset: '12.950000 USDC@wrap.alcor' }], tx: 'tclose', at: at + 120 });
  }
  store.putHop({
    id: 443, prev: null, deposit: null, quantity: '12.950000 USDC', to_domain: '1', to_recipient: USER,
    back_domain: '1', back_recipient: USER, tx: 'tclose', block: 3, at: at + 120,
  });
  store.upsertTransfer({
    key: withdrawalKey(443), direction: 'withdrawal', ref: 443, status: legStatus, account: HOP, evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '12950000', src_block: 3, src_time: at + 120, src_tx: 'tclose',
    ...(legStatus === 'released' ? { dst_time: at + 400, dst_tx: 'teth' } : {}),
  });
  return dKey;
}

test('a deposit an order sent on is not delivered while its leg waits to be claimed over there', () => {
  const store = new Store(':memory:');
  const dKey = orderWaxToEth(store, NOW - 900, 'provable');
  const all = activities(store, ctx);
  assert.equal(all.length, 1);
  const [a] = all;
  assert.equal(a.key, dKey);
  assert.deepEqual(a.from, { chain: 'wax', address: 'n.iqo.c.wam' });
  assert.deepEqual(a.to, { chain: 'mainnet', recipient: USER });
  assert.equal(a.state, 'action_needed');
  assert.equal(a.waitingOn, 'user');
  assert.equal(a.stage, 'Ready to claim on Ethereum');
  assert.equal(a.dstTx, null);
  // Its leg's key finds the same transfer.
  assert.deepEqual(activityOf(store, withdrawalKey(443), ctx), a);
  assert.equal(summary(all, 'all', NOW, kind).byState.action_needed, 1);
});

test('a deposit an order sent on is delivered when its leg is paid out over there', () => {
  const store = new Store(':memory:');
  const dKey = orderWaxToEth(store, NOW - 900, 'released');
  const [a] = activities(store, ctx);
  assert.equal(a.key, dKey);
  assert.equal(a.state, 'delivered');
  assert.equal(a.finishedAt, NOW - 500);
  assert.equal(a.dstTx, 'teth');
});

test('a hop withdrawal no deposit can be traced to is listed on its own, not lost', () => {
  const store = new Store(':memory:');
  orderWaxToEth(store, NOW - 900, 'provable', false);
  const all = activities(store, ctx);
  assert.deepEqual(all.map((a) => [a.key, a.state]), [
    [withdrawalKey(443), 'action_needed'],
    [depositKey(WAX, 139), 'delivered'],
  ]);
  assert.equal(activityOf(store, withdrawalKey(443), ctx)?.state, 'action_needed');
});

// --- a swap on the way: a deposit to bridgeroute, followed through its steps -----------------------

const routed: ActivityContext = { ...ctx, route: 'route.alcor' };
const stepsOf = (a: { steps?: { step: string; state: string }[] }) => (a.steps ?? []).map((s) => `${s.step}:${s.state}`);

test('a swap on the way is in progress into Telos, going where its memo says, every step ahead of it', () => {
  const store = new Store(':memory:');
  const dKey = depositKey(WAX, 139);
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 139, status: 'seen', account: 'route.alcor', evm_address: 'n.iqo.c.wam',
    token: USDC_WAX, domain: WAX, amount: '13000000', memo: `1:${USER}|0.000000 USDC@wrap.alcor|market`,
    src_block: 1, src_time: NOW - 10, src_tx: 'twax',
  });
  const a = activityOf(store, dKey, routed)!;
  assert.equal(a.state, 'in_progress');
  assert.deepEqual(a.to, { chain: 'mainnet', recipient: USER });
  assert.deepEqual(stepsOf(a), ['in:now', 'swap:next', 'out:next']);
  assert.ok(a.percent < 50);
});

test('credited to bridgeroute it is not delivered: it waits for its swap, the step under way', () => {
  const store = new Store(':memory:');
  const key = depositKey(WAX, 139);
  store.upsertTransfer({
    key, direction: 'deposit', ref: 139, status: 'forwarded', account: 'route.alcor', evm_address: 'n.iqo.c.wam',
    token: USDC_WAX, domain: WAX, amount: '13000000', memo: `1:${USER}|12.9 USDC@wrap.alcor|${NOW}|${WAX}:n.iqo.c.wam`,
    src_block: 1, src_time: NOW - 900, src_tx: 'twax', dst_time: NOW - 840, dst_tx: 'tforward',
  });
  // The order opened, not ended.
  store.putSwapOpened({
    chain: 'telos', id: 2, payout_tx: 'tforward', recipient: `1:${USER}`, back: `${WAX}:n.iqo.c.wam`,
    input: '13.000000 USDC@wrap.alcor', least: '12.900000 USDC@wrap.alcor', deadline: NOW, opened_at: NOW - 840,
  });
  const a = activityOf(store, key, routed)!;
  assert.equal(a.state, 'in_progress');
  assert.equal(a.stage, 'Swapping');
  assert.equal(a.percent, 50);
  assert.deepEqual(stepsOf(a), ['in:done', 'swap:now', 'out:next']);
  assert.equal(a.steps![0].at, NOW - 840);
  assert.equal(a.steps![1].input, '13.000000 USDC@wrap.alcor');
});

test('an open order whose best route pays under its least waits for the price, and says by how much and until when', () => {
  const store = new Store(':memory:');
  const key = depositKey(WAX, 140);
  store.upsertTransfer({
    key, direction: 'deposit', ref: 140, status: 'forwarded', account: 'route.alcor', evm_address: 'agmxo.wam',
    token: USDC_WAX, domain: WAX, amount: '197202', memo: `privatepool1|3.382545 USDC@wrap.alcor|${NOW + 1800}|${WAX}:agmxo.wam`,
    src_block: 1, src_time: NOW - 60, src_tx: 'twax', dst_time: NOW - 10, dst_tx: 'tpay',
  });
  store.putSwapOpened({
    chain: 'telos', id: 87, payout_tx: 'tpay', recipient: 'privatepool1', back: `${WAX}:agmxo.wam`,
    input: '0.00197202 ETH@wrap.alcor', least: '3.382545 USDC@wrap.alcor', deadline: NOW + 1800, opened_at: NOW - 10,
  });
  const read = Math.floor(Date.now() / 1000);
  try {
    rememberSwapQuotes([{ chain: 'telos', id: 87, best: { out: '3.374413 USDC', at: read } }]);
    const waiting = activityOf(store, key, routed)!;
    assert.equal(waiting.state, 'in_progress');
    assert.equal(waiting.waitingOn, 'price');
    assert.equal(waiting.stage, 'Waiting for the price');
    const swap = waiting.steps![1];
    assert.equal(swap.stage, 'Waiting for the price');
    assert.equal(swap.least, '3.382545 USDC@wrap.alcor');
    assert.deepEqual(swap.best, { out: '3.374413 USDC', at: read });
    assert.equal(swap.deadline, NOW + 1800);

    // The pools pay the least again: it swaps on the executor's next round.
    rememberSwapQuotes([{ chain: 'telos', id: 87, best: { out: '3.390000 USDC', at: read } }]);
    const swapping = activityOf(store, key, routed)!;
    assert.equal(swapping.waitingOn, 'bridge');
    assert.equal(swapping.stage, 'Swapping');

    // A quote older than a minute is not shown, nor waited on.
    rememberSwapQuotes([{ chain: 'telos', id: 87, best: { out: '3.374413 USDC', at: read - 120 } }]);
    const stale = activityOf(store, key, routed)!;
    assert.equal(stale.waitingOn, 'bridge');
    assert.equal(stale.steps![1].best, null);
  } finally {
    rememberSwapQuotes([]);
  }
});

test('swapped and sent on, it follows the leg, and is delivered with what reached the recipient, the fee out', () => {
  const store = new Store(':memory:');
  const dKey = orderWaxToEth(store, NOW - 900, 'provable');
  const moving = activityOf(store, dKey, routed)!;
  assert.equal(moving.state, 'action_needed');
  assert.deepEqual(stepsOf(moving), ['in:done', 'swap:done', 'out:now']);
  assert.equal(moving.steps![1].tx, 'tclose');
  assert.deepEqual(moving.steps![1].paid, [{ to: `1:${USER}`, asset: '12.950000 USDC@wrap.alcor' }]);

  const done = new Store(':memory:');
  const key = orderWaxToEth(done, NOW - 900, 'released');
  done.upsertTransfer({ key: withdrawalKey(443), direction: 'withdrawal', ref: 443, status: 'released', fee: '25465' });
  const a = activityOf(done, key, routed)!;
  assert.equal(a.state, 'delivered');
  assert.equal(a.dstTx, 'teth');
  assert.deepEqual(stepsOf(a), ['in:done', 'swap:done', 'out:done']);
  assert.equal(a.steps![2].amount, '12.924535');
  assert.equal(a.steps![2].fee, '25465');
});

test('an order written names the deposit it paid in as changed, so the stream sends its step', () => {
  const store = new Store(':memory:');
  const named: string[] = [];
  orderWaxToEth(store, NOW - 900, 'provable', false);
  store.onChange((key) => named.push(key));
  store.putSwapOpened({
    chain: 'telos', id: 2, payout_tx: 'tforward', recipient: `1:${USER}`, back: `${WAX}:n.iqo.c.wam`,
    input: '13.000000 USDC@wrap.alcor', least: '12.900000 USDC@wrap.alcor', deadline: NOW, opened_at: NOW - 840,
  });
  store.putSwapClosed({ chain: 'telos', id: 2, outcome: 'swapped', paid: [{ to: `1:${USER}`, asset: '12.950000 USDC@wrap.alcor' }], tx: 'tclose', at: NOW - 780 });
  assert.deepEqual(named, [depositKey(WAX, 139), depositKey(WAX, 139)]);
});

test("a parked deposit's credit read again after its forward keeps the forward's transaction, which finds its order", () => {
  const store = new Store(':memory:');
  const key = depositKey(WAX, 335);
  const credit = {
    key, direction: 'deposit' as const, ref: 335, status: 'parked' as const, account: 'route.alcor', evm_address: 'merchant1111',
    token: USDC_WAX, domain: WAX, amount: '13000000', memo: `1:${USER}|12.9 USDC@wrap.alcor|${NOW}|${WAX}:merchant1111`,
    src_block: 1, src_time: NOW - 900, src_tx: 'twax', dst_time: NOW - 840, dst_tx: 'tcredit',
  };
  store.upsertTransfer(credit);
  store.upsertTransfer({ key, direction: 'deposit', ref: 335, status: 'forwarded', dst_tx: 'tforward' });
  // The same credit, asked of the table after the fact: older than `forwarded`, it moves nothing that finished it.
  store.upsertTransfer(credit);
  assert.equal(store.getTransfer(key)!.status, 'forwarded');
  assert.equal(store.getTransfer(key)!.dst_tx, 'tforward');
  store.putSwapOpened({
    chain: 'telos', id: 8, payout_tx: 'tforward', recipient: `1:${USER}`, back: `${WAX}:merchant1111`,
    input: '13.000000 USDC@wrap.alcor', least: '12.900000 USDC@wrap.alcor', deadline: NOW, opened_at: NOW - 838,
  });
  assert.deepEqual(stepsOf(activityOf(store, key, routed)!), ['in:done', 'swap:now', 'out:next']);
});

// --- by a transaction: any transaction of a transfer finds it, as its key does ---------------------

const EVM_TX = '0x' + '9f3c'.repeat(16);
const TELOS_TX = '7a1d'.repeat(16);

test('a direct deposit is found by the transaction that sent it and the one that paid it out, in any case, with or without 0x', () => {
  const store = new Store(':memory:');
  const key = depositKey(1, 50);
  store.upsertTransfer({
    key, direction: 'deposit', ref: 50, status: 'credited', account: 'bob', evm_address: USER, token: USDC_ETH, domain: '1',
    amount: '5000000', src_block: 1, src_time: NOW - 100, src_tx: EVM_TX, dst_time: NOW - 50, dst_tx: TELOS_TX,
  });
  const byKey = activityOf(store, key, ctx)!;
  const bare = EVM_TX.slice(2);
  for (const tx of [EVM_TX, EVM_TX.toUpperCase().replace('0X', '0x'), bare, bare.toUpperCase(), `0X${bare}`, ` ${EVM_TX} `,
    TELOS_TX, TELOS_TX.toUpperCase(), `0x${TELOS_TX}`]) {
    assert.deepEqual(activityOf(store, tx, ctx), byKey, tx);
  }
  // Unknown: a hash nobody sent, or a word.
  assert.equal(activityOf(store, '0x' + 'ee'.repeat(32), ctx), undefined);
  assert.equal(activityOf(store, 'nope', ctx), undefined);
  assert.equal(activityOf(store, '', ctx), undefined);
});

test("a hop leg's transactions answer the whole journey", () => {
  const store = new Store(':memory:');
  const key = hopEthToWax(store, NOW - 600, 'released');
  const journey = activityOf(store, key, ctx)!;
  // The deposit's, the hop's bind that opened the leg, the leg's payout on WAX.
  for (const tx of ['0xsrc', 'tbind', 'twax']) assert.deepEqual(activityOf(store, tx, ctx), journey, tx);
});

test("an order's way on is found by its payout and by the transaction that ended it", () => {
  const store = new Store(':memory:');
  const key = orderWaxToEth(store, NOW - 900, 'released');
  const a = activityOf(store, key, ctx)!;
  for (const tx of ['twax', 'tforward', 'tclose', 'teth']) assert.deepEqual(activityOf(store, tx, ctx), a, tx);

  // An order that ended on Telos opened no withdrawal: its ending is found through its payout.
  const local = depositKey(WAX, 140);
  store.upsertTransfer({
    key: local, direction: 'deposit', ref: 140, status: 'forwarded', account: 'route.alcor', evm_address: 'n.iqo.c.wam',
    token: USDC_WAX, domain: WAX, amount: '13000000', src_block: 1, src_time: NOW - 300, src_tx: 'twax2',
    dst_time: NOW - 240, dst_tx: 'tpay',
  });
  store.putSwapOpened({
    chain: 'telos', id: 3, payout_tx: 'tpay', recipient: 'bob', back: `${WAX}:n.iqo.c.wam`,
    input: '13.000000 USDC@wrap.alcor', least: '12.900000 USDC@wrap.alcor', deadline: NOW, opened_at: NOW - 240,
  });
  store.putSwapClosed({ chain: 'telos', id: 3, outcome: 'swapped', paid: [{ to: 'bob', asset: '12.950000 USDC@wrap.alcor' }], tx: 'tdone', at: NOW - 200 });
  assert.equal(activityOf(store, 'tdone', ctx)?.key, local);
});

test('a refused deposit is found by its way back, and a rollback by its reissue', () => {
  const store = new Store(':memory:');
  store.upsertTransfer({
    key: depositKey(1, 4), direction: 'deposit', ref: 4, status: 'bounced', account: 'nobody', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 1, src_time: NOW - 5000, src_tx: '0xsent', dst_tx: 'tback',
  });
  store.upsertTransfer({
    key: withdrawalKey(9), direction: 'withdrawal', ref: 9, status: 'released', account: 'bridge.alcor', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '5000000', src_block: 5, src_time: NOW - 3600, src_tx: 'tback',
    dst_time: NOW - 1000, dst_tx: '0xrefund',
  });
  store.upsertTransfer({
    key: withdrawalKey(12), direction: 'withdrawal', ref: 12, status: 'refunded', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1000000', src_block: 6, src_time: NOW - 900, src_tx: 'tburn', refund_tx: 'treissue',
  });
  for (const tx of ['0xsent', 'tback', '0xrefund']) assert.equal(activityOf(store, tx, ctx)?.key, 'd:1:4', tx);
  assert.equal(activityOf(store, 'treissue', ctx)?.key, 'w:12');
});

test('TON is found by the vault transaction or the sender\'s, in base64 or in hex; base58 only as written', () => {
  const store = new Store(':memory:');
  const vault = Buffer.alloc(32, 0xfb);
  const trace = Buffer.alloc(32, 0x3e);
  store.upsertTransfer({
    key: depositKey('ton', 1), direction: 'deposit', ref: 1, status: 'seen', account: 'bob', evm_address: USER,
    domain: 'ton', amount: '1', src_block: 1, src_time: NOW - 60, src_tx: vault.toString('base64'), src_trace: trace.toString('base64'),
  });
  const SUI = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  store.upsertTransfer({
    key: depositKey('sui', 2), direction: 'deposit', ref: 2, status: 'seen', account: 'bob', evm_address: USER,
    domain: 'sui', amount: '1', src_block: 1, src_time: NOW - 60, src_tx: SUI,
  });
  for (const tx of [vault.toString('base64'), vault.toString('base64url'), vault.toString('hex'), vault.toString('hex').toUpperCase(),
    trace.toString('base64'), trace.toString('hex')]) {
    assert.equal(activityOf(store, tx, ctx)?.key, depositKey('ton', 1), tx);
  }
  assert.equal(activityOf(store, SUI, ctx)?.key, depositKey('sui', 2));
  assert.equal(activityOf(store, SUI.toLowerCase(), ctx), undefined);
});

test('a transaction of several transfers answers the one it started, then the one sent first', () => {
  const store = new Store(':memory:');
  // tmix paid out deposit 60 (sent earlier) and opened withdrawals 21 and 20 (sent together).
  store.upsertTransfer({
    key: depositKey(1, 60), direction: 'deposit', ref: 60, status: 'credited', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1000000', src_block: 1, src_time: NOW - 900, src_tx: '0xa', dst_time: NOW - 100, dst_tx: 'tmix',
  });
  for (const id of [21, 20]) {
    store.upsertTransfer({
      key: withdrawalKey(id), direction: 'withdrawal', ref: id, status: 'burned', account: 'bob', evm_address: USER,
      token: USDC_ETH, domain: '1', amount: '1000000', src_block: 2, src_time: NOW - 100, src_tx: 'tmix',
    });
  }
  assert.equal(activityOf(store, 'tmix', ctx)?.key, 'w:20');
  // Opened at different times, the one sent first.
  store.upsertTransfer({ key: withdrawalKey(21), direction: 'withdrawal', ref: 21, status: 'burned', src_time: NOW - 200 });
  assert.equal(activityOf(store, 'tmix', ctx)?.key, 'w:21');
});

test('a whole Tron address is searched as its 20 bytes, as the ledger keeps it; a bad checksum is only text', () => {
  assert.equal(partyOf('TJtcY8GrpoWXr5bXCvFSSbXJN6zNvoTbAw'), '0x61dab2e52c09c5209d99bd196868445333611509');
  assert.equal(partyOf(' TJtcY8GrpoWXr5bXCvFSSbXJN6zNvoTbAw '), '0x61dab2e52c09c5209d99bd196868445333611509');
  assert.equal(partyOf('TJtcY8GrpoWXr5bXCvFSSbXJN6zNvoTbAx'), 'tjtcy8grpowxr5bxcvfssbxjn6znvotbax');
  assert.equal(partyOf('TJtcY8'), 'tjtcy8', 'the start of a name stays text');
  assert.equal(partyOf('0xABCDEF'), '0xabcdef');
});

// --- where a transfer ends: a swap over there, an account a factory makes -----------------------

/** Ethereum -> Telos -> WAX, paid out to bridgeroute there, whose order swaps it for `dkyaq.waa`. */
function hopToRouteOnWax(store: Store, at: number, order: 'none' | 'open' | 'swapped' | 'expired') {
  const dKey = depositKey(1, 31);
  const far = `dkyaq.waa|0.442406 TLM@alien.worlds|${at + 1800}`;
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 31, status: 'forwarded', account: HOP, evm_address: USER, token: USDC_ETH,
    domain: '1', amount: '5000000', memo: `${WAX}:route.alcor|1:${USER}|${far}`, src_block: 100, src_time: at, src_tx: '0xsrc2',
  });
  store.putHop({
    id: 8, prev: null, deposit: dKey, quantity: '5.000000 USDC', to_domain: WAX, to_recipient: 'route.alcor',
    back_domain: '1', back_recipient: USER, tx: 'tbind2', block: 200, at: at + 60,
  });
  store.upsertTransfer({
    key: withdrawalKey(8), direction: 'withdrawal', ref: 8, status: order === 'none' ? 'burned' : 'released', account: HOP,
    evm_address: 'route.alcor', token: USDC_WAX, domain: WAX, amount: '5000000', src_block: 200, src_time: at + 60, src_tx: 'tbind2',
    ...(order === 'none' ? {} : { dst_time: at + 300, dst_tx: 'twaxpay' }),
  });
  if (order !== 'none') {
    store.putSwapOpened({
      chain: 'wax', id: 66, payout_tx: 'twaxpay', recipient: 'dkyaq.waa', back: 'dkyaq.waa',
      input: '5.000000 USDC@wrap.alcor', least: '0.4424 TLM@alien.worlds', deadline: at + 1800, opened_at: at + 300,
    });
  }
  if (order === 'swapped') {
    store.putSwapClosed({
      chain: 'wax', id: 66, outcome: 'swapped', tx: 'twaxclose', at: at + 310,
      paid: [{ to: 'fees.alcor', asset: '0.0010 TLM@alien.worlds' }, { to: 'dkyaq.waa', asset: '0.4467 TLM@alien.worlds' }],
    });
  }
  if (order === 'expired') {
    store.putSwapClosed({ chain: 'wax', id: 66, outcome: 'expired', tx: 'twaxclose', at: at + 310, paid: [{ to: 'dkyaq.waa', asset: '5.000000 USDC@wrap.alcor' }] });
  }
  return dKey;
}

test('a hop paid to bridgeroute over there reaches the account its order delivers to, with what it bought', () => {
  const store = new Store(':memory:');
  const key = hopToRouteOnWax(store, NOW - 600, 'swapped');
  const a = activityOf(store, key, ctx)!;
  assert.deepEqual(a.to, { chain: 'wax', recipient: 'dkyaq.waa' });
  assert.deepEqual(a.swap, { symbol: 'TLM', contract: 'alien.worlds', amount: '0.4467', chain: 'wax', outcome: 'swapped' });
  assert.equal(a.signup, undefined);
  // Found by the account it reached, not by bridgeroute.
  assert.deepEqual(feed(activities(store, ctx), { party: 'dkyaq.waa' }, 10).items.map((x) => x.key), [key]);
});

test('before its order opens the far memo names the account and the token; an order that gave it back bought nothing', () => {
  const moving = new Store(':memory:');
  const a = activityOf(moving, hopToRouteOnWax(moving, NOW - 60, 'none'), ctx)!;
  assert.deepEqual(a.to, { chain: 'wax', recipient: 'dkyaq.waa' });
  assert.deepEqual(a.swap, { symbol: 'TLM', contract: 'alien.worlds', amount: null, chain: 'wax', outcome: null });

  const expired = new Store(':memory:');
  const b = activityOf(expired, hopToRouteOnWax(expired, NOW - 600, 'expired'), ctx)!;
  assert.deepEqual(b.swap, { symbol: 'TLM', contract: 'alien.worlds', amount: null, chain: 'wax', outcome: 'expired' });
});

test('an order closing over there names the transfer that paid it in, so the stream sends it', () => {
  const store = new Store(':memory:');
  hopToRouteOnWax(store, NOW - 600, 'open');
  const named: string[] = [];
  store.onChange((key) => named.push(key));
  store.putSwapClosed({ chain: 'wax', id: 66, outcome: 'swapped', tx: 'twaxclose', at: NOW, paid: [{ to: 'dkyaq.waa', asset: '0.4467 TLM@alien.worlds' }] });
  assert.deepEqual(named, [withdrawalKey(8)]);
});

test('a swap on Telos says what its order bought, once it swapped', () => {
  const store = new Store(':memory:');
  const a = activityOf(store, orderWaxToEth(store, NOW - 900, 'released'), routed)!;
  assert.deepEqual(a.swap, { symbol: 'USDC', contract: 'wrap.alcor', amount: '12.95', chain: 'telos', outcome: 'swapped' });
});

test('a transfer to an account factory reaches the account its request names, in either form', async () => {
  const { requestedAccount } = await import('../services/indexer/signups.ts');
  const key = 'PUB_K1_4yTp9kp2JsTudNPiZsJwTEdtK4QqAceoKwwMNYNTx1cMpFTRgW';
  assert.equal(requestedAccount(`vasya.ac:${key}:${key}|56:${USER}`), 'vasya.ac');
  assert.equal(requestedAccount('15686568569603096576' + '1016584697680901733823934875031010872679428697709427288375000512758614788643813616221731'), 'vasya.ac');
  assert.equal(requestedAccount('just a note'), null);
  assert.equal(requestedAccount(null), null);

  // A hop to the WAX factory: its far memo is the request.
  const store = new Store(':memory:');
  const dKey = depositKey(1, 32);
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 32, status: 'forwarded', account: HOP, evm_address: USER, token: USDC_ETH,
    domain: '1', amount: '3000000', memo: `${WAX}:al|1:${USER}|newbie.al:${key}:${key}`, src_block: 1, src_time: NOW - 100, src_tx: '0xs',
  });
  const hop = activityOf(store, dKey, ctx)!;
  assert.deepEqual(hop.to, { chain: 'wax', recipient: 'newbie.al' });
  assert.deepEqual(hop.signup, { account: 'newbie.al', factory: 'al' });

  // A direct deposit to the Telos factory; a withdrawal to a factory, whose memo is not kept.
  store.upsertTransfer({
    key: depositKey(1, 33), direction: 'deposit', ref: 33, status: 'forwarded', account: 'ac', evm_address: USER, token: USDC_ETH,
    domain: '1', amount: '3000000', memo: `vasya.ac:${key}:${key}|1:${USER}`, src_block: 1, src_time: NOW - 90,
  });
  assert.deepEqual(activityOf(store, depositKey(1, 33), ctx)!.signup, { account: 'vasya.ac', factory: 'ac' });
  store.upsertTransfer({
    key: withdrawalKey(90), direction: 'withdrawal', ref: 90, status: 'released', account: 'v5xalc21.ac', evm_address: 'al',
    token: USDC_WAX, domain: WAX, amount: '3000000', src_block: 1, src_time: NOW - 80,
  });
  const out = activityOf(store, withdrawalKey(90), ctx)!;
  assert.deepEqual(out.to, { chain: 'wax', recipient: 'al' });
  assert.deepEqual(out.signup, { account: null, factory: 'al' });
});

test('a journey to a factory says the account it makes, as the feed does', async () => {
  const { journey } = await import('../services/indexer/hops.ts');
  const store = new Store(':memory:');
  const key = 'PUB_K1_4yTp9kp2JsTudNPiZsJwTEdtK4QqAceoKwwMNYNTx1cMpFTRgW';
  const dKey = depositKey(1, 34);
  store.upsertTransfer({
    key: dKey, direction: 'deposit', ref: 34, status: 'forwarded', account: HOP, evm_address: USER, token: USDC_ETH,
    domain: '1', amount: '3000000', memo: `${WAX}:al|1:${USER}|newbie.al:${key}:${key}`, src_block: 1, src_time: NOW - 100,
  });
  const j = journey(store, dKey, (r) => r, ctx.chainOf, HOP, progress)!;
  assert.deepEqual(j.signup, { account: 'newbie.al', factory: 'al' });
});

test('a deposit kept at its address is stuck after the grace period, and the public feed lists it; dust never is', () => {
  const store = new Store(':memory:');
  const at = (reason: string | null, since: number, address: string) => ({
    key: `a:bsc:${address}:USDT`, chain: 'bsc', domain: '56', address, symbol: 'USDT', precision: 6, amount: '5000000',
    since, reason, nextTry: null, to: { chain: 'telos', recipient: 'favour.ac' }, buys: null,
  });
  store.replaceWaiting([
    at('sanctioned: its destination 0xab is rated severe', NOW - 3600, '0x01'),
    at('sanctioned: its destination 0xab is rated severe', NOW - 60, '0x02'),
    at('under the minimum of its route: waits for more', NOW - 3600, '0x03'),
    at(null, NOW - 3600, '0x04'),
  ]);
  const waiting = store.allWaiting().map((w) => activityOf(store, w.key, ctx)!);
  const stuck = waiting.filter((a) => a.stuck).map((a) => a.key);
  assert.deepEqual(stuck, ['a:bsc:0x01:USDT']);
  assert.ok(waiting.every((a) => a.state === 'in_progress'));
  // A screen's verdict is not said on the public page.
  assert.equal(waiting.find((a) => a.key === 'a:bsc:0x01:USDT')!.stage, 'Held for review at the deposit address — the funds are safe');

  // Without a party only the stuck one is in the feed; `attention` lists it beside what is the user's to release.
  store.upsertTransfer({
    key: withdrawalKey(91), direction: 'withdrawal', ref: 91, status: 'provable', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1000000', fee: '0', src_block: 1, src_time: NOW - 50,
  });
  const all = [...waiting, ...activities(store, ctx)];
  assert.deepEqual(feed(all, {}, 25).items.map((a) => a.key).sort(), ['a:bsc:0x01:USDT', withdrawalKey(91)].sort());
  assert.deepEqual(feed(all, { attention: true }, 25).items.map((a) => a.key).sort(), ['a:bsc:0x01:USDT', withdrawalKey(91)].sort());
  assert.deepEqual(feed(all, { attention: true, party: '0x02' }, 25).items.length, 0);
});

test('a hold an operator has to lift makes a transfer stuck; a wait on gas does not', () => {
  const store = new Store(':memory:');
  store.upsertTransfer({
    key: depositKey(1, 92), direction: 'deposit', ref: 92, status: 'parked', account: 'bob', evm_address: USER,
    token: USDC_ETH, domain: '1', amount: '1000000', src_block: 1, src_time: NOW - 3600,
  });
  const held = { ...ctx, progress: { ...progress, hold: () => ({ flag: 'held' as const, stage: 'Held for review on Telos — the funds are safe', until: null, stuck: true as const }) } };
  const gas = { ...ctx, progress: { ...progress, hold: () => ({ flag: 'gas-wait' as const, stage: 'Waiting for lower gas on Ethereum', until: null }) } };
  const a = activityOf(store, depositKey(1, 92), held)!;
  assert.equal(a.stuck, true);
  assert.equal(a.state, 'in_progress');
  assert.equal(activityOf(store, depositKey(1, 92), gas)!.stuck, undefined);
  assert.deepEqual(feed([a], { attention: true }, 25).items.map((x) => x.key), [depositKey(1, 92)]);
});
