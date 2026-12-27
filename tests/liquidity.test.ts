/**
 * The liquidity report: cost against the exchanges' price both ways, what makes
 * a gap, no route against not measured, flow per chain and on the hub, what a
 * hop carries through left out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GAP, QUOTE_TOKEN, liquidityReport, type LiquiditySources } from '../services/indexer/liquidity.ts';
import type { SwapQuote, SwapToken } from '../src/swap/quote.ts';

const SOL: SwapToken = { contract: 'wrap.alcor', symbol: 'SOL', precision: 8 };
const EASY: SwapToken = { contract: 'mon3y', symbol: 'EASY', precision: 6 };

/** A router that pays `keep` of the fair value on every swap, through pool 7. */
const paying = (keep: number, price = 50) => async (_chain: string, input: SwapToken, output: SwapToken, amount: bigint): Promise<SwapQuote> => {
  const inUsd = (Number(amount) / 10 ** input.precision) * (input.symbol === 'USDC' ? 1 : price);
  const outTokens = (inUsd * keep) / (output.symbol === 'USDC' ? 1 : price);
  const out = BigInt(Math.floor(outTokens * 10 ** output.precision));
  return { out, via: null, priceImpact: 0, steps: [{ input, output, amount, out, change: 0n, transfers: [], priceImpact: 0, pools: [7], markets: [] }] };
};

const sources = (over: Partial<LiquiditySources>): LiquiditySources => ({
  markets: [{ chain: 'xpr', token: SOL }],
  flows: [],
  telosFlows: [],
  waited: [],
  usd: async (symbol) => (symbol === 'SOL' ? 50 : null),
  swap: paying(0.98),
  now: 1_800_000_000,
  retryMs: [1, 1, 1],
  ...over,
});

test('cost is what a swap loses against the exchanges, sold and bought', async () => {
  const r = await liquidityReport(sources({ flows: [{ chain: 'xpr', symbol: 'SOL', direction: 'withdrawal', amount: 20, count: 3 }] }));
  const m = r.markets[0];
  assert.equal(m.priceUsd, 50);
  assert.deepEqual(m.sell.map((f) => f.costBps), [200, 200, 200]);
  assert.deepEqual(m.buy.map((f) => f.costBps), [200, 200, 200]);
  assert.deepEqual(m.sell[0].pools, [7]);
  // A withdrawal to XPR is SOL arriving there: $1,000 in.
  assert.deepEqual(m.flow, { days: 30, inUsd: 1000, outUsd: 0, crossings: 3 });
  assert.equal(m.gap, true);
  assert.equal(m.lostUsd, 20);
  assert.deepEqual(r.gaps.map((g) => g.chain), ['xpr']);
});

test('no gap where the depth holds, or where nothing flows', async () => {
  const flows = [{ chain: 'xpr', symbol: 'SOL', direction: 'deposit' as const, amount: 20, count: 1 }];
  const deep = await liquidityReport(sources({ flows, swap: paying(1 - GAP.costBps / 10_000) }));
  assert.equal(deep.markets[0].gap, false);
  const quiet = await liquidityReport(sources({ swap: paying(0.5) }));
  assert.equal(quiet.markets[0].gap, false);
  assert.equal(quiet.markets[0].lostUsd, 0);
});

test('no route is a gap that loses the whole flow; a waited order counts as flow seen', async () => {
  const r = await liquidityReport(sources({ swap: async () => null, waited: [{ chain: 'xpr', symbol: 'SOL', count: 2 }] }));
  const m = r.markets[0];
  assert.deepEqual(m.sell.map((f) => f.costBps), [null, null, null]);
  assert.equal(m.sell[0].unread, undefined);
  assert.equal(m.waited.orders, 2);
  assert.equal(m.gap, true);
});

test('a 429 is asked again; a router that never answers is not measured, not "no route"', async () => {
  let calls = 0;
  const flaky = paying(0.9);
  const once = await liquidityReport(sources({
    swap: (...a) => (++calls === 1 ? Promise.reject(new Error('getRoute -> HTTP 429')) : flaky(...a)),
  }));
  assert.equal(once.unread, 0);
  assert.equal(once.markets[0].sell[0].costBps, 1000);

  const down = await liquidityReport(sources({
    flows: [{ chain: 'xpr', symbol: 'SOL', direction: 'deposit', amount: 20, count: 1 }],
    swap: () => Promise.reject(new Error('getRoute -> HTTP 429')),
  }));
  const m = down.markets[0];
  assert.equal(down.unread, 6);
  assert.equal(m.sell[0].unread, true);
  assert.equal(m.gap, false);
  assert.equal(m.lostUsd, null);
  assert.match(m.note!, /not measured/);
});

test('Telos counts what started or ended there; a far chain its own crossings', async () => {
  // SOL from Solana: 4 carried on to XPR by a hop, 3 stayed on Telos. The hop's two legs are in `flows` only.
  const flows = [
    { chain: 'solana', symbol: 'SOL', direction: 'deposit' as const, amount: 7, count: 2 },
    { chain: 'xpr', symbol: 'SOL', direction: 'withdrawal' as const, amount: 4, count: 1 },
  ];
  const telosFlows = [{ chain: 'solana', symbol: 'SOL', direction: 'deposit' as const, amount: 3, count: 1 }];
  const r = await liquidityReport(sources({ flows, telosFlows, markets: [{ chain: 'telos', token: SOL }, { chain: 'xpr', token: SOL }] }));
  const [telos, xpr] = r.markets;
  assert.deepEqual(telos.flow, { days: 30, inUsd: 150, outUsd: 0, crossings: 1 });
  assert.deepEqual(xpr.flow, { days: 30, inUsd: 200, outUsd: 0, crossings: 1 });
});

test('what came in loses at the sell cost, what went out at the buy cost', async () => {
  // Selling SOL keeps 60%, buying it keeps 99%: $1,000 in and $2,000 out lose $400 + $20, not $3,000 at the worse side.
  const swap = async (chain: string, input: SwapToken, output: SwapToken, amount: bigint) =>
    paying(input.symbol === 'SOL' ? 0.6 : 0.99)(chain, input, output, amount);
  const flows = [
    { chain: 'xpr', symbol: 'SOL', direction: 'withdrawal' as const, amount: 20, count: 1 },
    { chain: 'xpr', symbol: 'SOL', direction: 'deposit' as const, amount: 40, count: 1 },
  ];
  const m = (await liquidityReport(sources({ flows, swap }))).markets[0];
  assert.deepEqual([m.flow.inUsd, m.flow.outUsd], [1000, 2000]);
  assert.equal(m.lostUsd, 420);
  assert.equal(m.gap, true);
});

test('the store leaves out of Telos what a hop carried through, and keeps what bridgeroute bought there and sent on', async () => {
  const { Store, depositKey, withdrawalKey } = await import('../services/indexer/db.ts');
  const store = new Store(':memory:');
  const hop = (id: number, deposit: string | null, prev: number | null) => store.putHop({
    id, prev, deposit, quantity: '1.000000 USDT', to_domain: '56', to_recipient: '0xabc', back_domain: '1', back_recipient: '0xdef',
    tx: `t${id}`, block: id, at: 2000,
  });
  const deposit = (nonce: number, status = 'credited') => store.upsertTransfer({
    key: depositKey('1', nonce), direction: 'deposit', ref: nonce, status: status as 'credited', domain: '1', token: 'usdt', amount: '1000000', src_block: nonce, src_time: 2000,
  });
  const withdrawal = (id: number) => store.upsertTransfer({
    key: withdrawalKey(id), direction: 'withdrawal', ref: id, status: 'released', domain: '56', token: 'usdt', amount: '1000000', src_block: id, src_time: 2000,
  });
  deposit(1); hop(11, depositKey('1', 1), null); withdrawal(11); // carried through Ethereum → BSC
  deposit(2); // stayed on Telos
  hop(12, null, null); withdrawal(12); // bridgeroute's swap on Telos, sent on to BSC
  hop(13, null, 12); withdrawal(13); // a way back
  const count = (rows: { direction: string; count: number }[]) =>
    Object.fromEntries(rows.map((r) => [r.direction, r.count]));
  assert.deepEqual(count(store.volume(1000, false)), { deposit: 2, withdrawal: 3 });
  assert.deepEqual(count(store.volumeOnTelos(1000)), { deposit: 1, withdrawal: 1 });
});

test('a token without an exchange price is listed unmeasured; the quote token itself is not listed', async () => {
  const quoted: string[] = [];
  const r = await liquidityReport(sources({
    markets: [{ chain: 'xpr', token: EASY }, { chain: 'xpr', token: QUOTE_TOKEN }],
    swap: async (...a) => { quoted.push(a[1].symbol); return null; },
  }));
  assert.equal(r.markets.length, 1);
  assert.equal(r.markets[0].priceUsd, null);
  assert.deepEqual(r.markets[0].sell, []);
  assert.equal(r.markets[0].gap, false);
  assert.deepEqual(quoted, []);
});

test('the store gives the orders that gave up since a time, and only those', async () => {
  const { Store } = await import('../services/indexer/db.ts');
  const store = new Store(':memory:');
  const open = (id: number, at: number) => store.putSwapOpened({
    chain: 'xpr', id, payout_tx: `p${id}`, recipient: 'alice', back: 'alice',
    input: '1.00000000 SOL@wrap.alcor', least: '50.000000 USDC@wrap.alcor', deadline: at + 600, opened_at: at,
  });
  open(1, 1000); open(2, 2000); open(3, 2000);
  store.putSwapClosed({ chain: 'xpr', id: 1, outcome: 'expired', paid: [], tx: 't1', at: 1600 });
  store.putSwapClosed({ chain: 'xpr', id: 2, outcome: 'expired', paid: [], tx: 't2', at: 2600 });
  store.putSwapClosed({ chain: 'xpr', id: 3, outcome: 'swapped', paid: [], tx: 't3', at: 2100 });
  assert.deepEqual(store.swapsGivenUp(1500).map((r) => ({ ...r })), [{ chain: 'xpr', input: '1.00000000 SOL@wrap.alcor', least: '50.000000 USDC@wrap.alcor' }]);
});
