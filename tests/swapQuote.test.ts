/**
 * The best swap bridgeroute can make (swap/quote.ts), on a router stood in
 * for: one question in the shape bridgeroute sends, its answer taken only when
 * bridgeroute could send its legs — in one step, or two through one token.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bestSwap, type QuoteOptions, type Router, type RouterRoute, type RouterShape, type SwapToken } from '../src/swap/quote.ts';

const BNB: SwapToken = { contract: 'wrap.alcor', symbol: 'BNB', precision: 8 };
const USDC: SwapToken = { contract: 'wrap.alcor', symbol: 'USDC', precision: 6 };
const POL: SwapToken = { contract: 'wrap.alcor', symbol: 'POL', precision: 8 };
const ETH: SwapToken = { contract: 'wrap.alcor', symbol: 'ETH', precision: 8 };

/** A router giving `route` to every question, and the shapes it was asked for. */
function answering(route: RouterRoute | null): { router: Router; asked: RouterShape[] } {
  const asked: RouterShape[] = [];
  return { asked, router: async (_a, _b, _amount, _bps, shape) => { asked.push(shape); return route; } };
}

const options = (router: Router, over: Partial<QuoteOptions> = {}): QuoteOptions => ({
  router, venues: new Map([['swap.alcor', 1], ['book.alcor', 3]]), through: 'wrap.alcor', slippageBps: 50n, ...over,
});

// 1 BNB: most into the book, the rest into pool 108 — legs side by side, all in BNB.
const SIDE_BY_SIDE: RouterRoute = {
  out: 6_800_000_000_00n, priceImpact: 0.2, pools: [108], markets: [2],
  transfers: [
    { tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '0.80000000 BNB', memo: 'swap#2#541680000' },
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '0.20000000 BNB', memo: 'swapexactin#108#<account>#1.0 POL@wrap.alcor#0' },
  ],
};

// A pool into ETH, then ETH into the book: no one step, but two through ETH.
const CHAINED: RouterRoute = {
  out: 800_000_000_000n, priceImpact: 0, pools: [116], markets: [4],
  transfers: [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '1.00000000 BNB', memo: 'swapexactout#116#<account>#0.3 ETH@wrap.alcor#0' },
    { tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '0.30000000 ETH', memo: 'swap#4#1' },
  ],
};

test('one question, in the shape bridgeroute sends, and its legs side by side are one step', async () => {
  const { router, asked } = answering(SIDE_BY_SIDE);
  const q = await bestSwap(BNB, POL, 100_000_000n, options(router));
  assert.deepEqual(asked, [{ through: 'wrap.alcor', book: true }]);
  assert.ok(q);
  assert.equal(q.via, null);
  assert.equal(q.out, SIDE_BY_SIDE.out);
  assert.deepEqual(q.steps[0].transfers.map((t) => [t.to, t.quantity]), [
    ['book.alcor', '0.80000000 BNB'], ['swap.alcor', '0.20000000 BNB'],
  ]);
});

test('only legs bridgeroute can send: to a listed venue, all of the order, at its places', async () => {
  const unlisted: RouterRoute = { ...SIDE_BY_SIDE, transfers: [{ ...SIDE_BY_SIDE.transfers[0], to: 'evil.swap' }, SIDE_BY_SIDE.transfers[1]] };
  const short: RouterRoute = { ...SIDE_BY_SIDE, transfers: [SIDE_BY_SIDE.transfers[0]] };
  const places: RouterRoute = { ...SIDE_BY_SIDE, transfers: [{ ...SIDE_BY_SIDE.transfers[0], quantity: '0.8000000 BNB' }, SIDE_BY_SIDE.transfers[1]] };
  for (const route of [unlisted, short, places]) {
    assert.equal(await bestSwap(BNB, POL, 100_000_000n, options(answering(route).router)), null);
  }
  assert.equal(await bestSwap(BNB, POL, 0n, options(answering(SIDE_BY_SIDE).router)), null, 'nothing to swap');
});

test('a chain through one token is two steps through it, only where bridgeroute has execvia', async () => {
  const q = await bestSwap(BNB, POL, 100_000_000n, options(answering(CHAINED).router));
  assert.ok(q);
  assert.deepEqual(q.via, ETH);
  assert.equal(q.steps[0].out, 30_000_000n, 'the share the router gave the legs in ETH');
  assert.deepEqual(q.steps[1].transfers.map((t) => t.quantity), ['0.30000000 ETH']);

  const { router, asked } = answering(CHAINED);
  assert.equal(await bestSwap(BNB, POL, 100_000_000n, options(router, { through: null })), null);
  assert.deepEqual(asked, [{ through: null, book: true }, { through: null, book: false }], 'then again without the book');
});

// 1000 USDC → XUSDC on XPR, 2026-11-23: the router's best was the book, the pools paid less but above the least.
const XUSDC: SwapToken = { contract: 'xtokens', symbol: 'XUSDC', precision: 6 };
const VIA_BOOK: RouterRoute = {
  out: 1_014_885_310n, priceImpact: 0, pools: [], markets: [4],
  transfers: [{ tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '1000.000000 USDC', memo: 'swap#4#1' }],
};
const VIA_POOLS: RouterRoute = {
  out: 1_004_670_000n, priceImpact: 0.3, pools: [1], markets: [],
  transfers: [{ tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '1000.000000 USDC', memo: 'swapexactin#1#<account>#1.000000 XUSDC@xtokens#0' }],
};
/** A router answering the book with `book` and no book with the pools, and the shapes it was asked for. */
function bookOrPools(book: RouterRoute): { router: Router; asked: RouterShape[] } {
  const asked: RouterShape[] = [];
  return { asked, router: async (_a, _b, _amount, _bps, shape) => { asked.push(shape); return shape.book ? book : VIA_POOLS; } };
}

test('no orderbook listed: the router is not asked for one', async () => {
  const { router, asked } = bookOrPools(VIA_BOOK);
  const q = await bestSwap(USDC, XUSDC, 1_000_000_000n, options(router, { venues: new Map([['swap.alcor', 1]]), through: null }));
  assert.equal(q?.out, VIA_POOLS.out);
  assert.deepEqual(asked, [{ through: null, book: false }]);
});

test('a book route bridgeroute cannot send gives way to the best without the book', async () => {
  const elsewhere: RouterRoute = { ...VIA_BOOK, transfers: [{ ...VIA_BOOK.transfers[0], to: 'other.book' }] };
  const { router, asked } = bookOrPools(elsewhere);
  const q = await bestSwap(USDC, XUSDC, 1_000_000_000n, options(router, { through: null }));
  assert.equal(q?.out, VIA_POOLS.out);
  assert.deepEqual(asked, [{ through: null, book: true }, { through: null, book: false }]);

  const sendable = await bestSwap(USDC, XUSDC, 1_000_000_000n, options(bookOrPools(VIA_BOOK).router, { through: null }));
  assert.equal(sendable?.out, VIA_BOOK.out, 'a book route it can send stays the best');
});

test("the router's own chain as it answered 600 USDC → POL on 2026-11-11", async () => {
  // Most on the book, the rest into ETH there and on through pools.
  const chain: RouterRoute = {
    out: 6_818_784_122_51n, priceImpact: 0.47, pools: [116, 108], markets: [5, 4],
    transfers: [
      { tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '498.000000 USDC', memo: 'swap#5#564179104477' },
      { tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '102.000000 USDC', memo: 'swap#4#4945273' },
      { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '0.04945273 ETH', memo: 'swapexactin#116,108#<account>#1143.06877861 POL@wrap.alcor#0' },
    ],
  };
  const q = await bestSwap(USDC, POL, 600_000_000n, options(answering(chain).router));
  assert.ok(q);
  assert.deepEqual(q.via, ETH);
  assert.equal(q.out, chain.out);
  assert.deepEqual(q.steps[0].transfers.map((t) => t.quantity), ['498.000000 USDC', '102.000000 USDC']);

  // A second token between, or one of another contract: not a route bridgeroute can send.
  const second: RouterRoute = { ...chain, transfers: [...chain.transfers, { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '1.000000 USDT', memo: 'x' }] };
  const foreign: RouterRoute = { ...chain, transfers: chain.transfers.map((t, i) => (i === 2 ? { ...t, tokenContract: 'evil.token' } : t)) };
  for (const r of [second, foreign]) {
    assert.equal(await bestSwap(USDC, POL, 600_000_000n, options(answering(r).router)), null);
  }
});

test('without the book: the router is asked for none, and a leg into it is refused', async () => {
  const { router, asked } = answering(SIDE_BY_SIDE);
  assert.equal(await bestSwap(BNB, POL, 100_000_000n, options(router, { noBook: true })), null);
  assert.deepEqual(asked, [{ through: 'wrap.alcor', book: false }]);
});
