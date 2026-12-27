/**
 * `/v1/swap/plan`: a journey that swaps at the source, on Telos or at the
 * destination, planned from `/v1/routes`, `/v1/chains` and quotes — the way
 * that delivers the most, or the reason none goes now.
 */
import { createHash } from 'node:crypto';
import { Address } from '@ton/core';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PlanRefused, swapPlan, type ChainReader, type PlanChain, type PlanContext, type PlanRequest, type PlanRoute, type Quote, type Quoter, type RouteQuoter,
} from '../services/indexer/plan.ts';
import { vaultAddress } from '../src/solana/program.ts';
import { NoPrice } from '../src/swap/prices.ts';
import { decimalAmount } from '../src/units.ts';

const NOW = 1_760_000_000;
const DEADLINE = NOW + 1800;
const USER = '0x5b38da6a701c568545dcfcb03fcb875f56beddc4';
const WAX = '1181148696416462999';
const XPR = '4057084141687023600';
const VAULTA = '12439917377594391589';

const chains: PlanChain[] = [
  { id: 'polygon', name: 'Polygon PoS', chainId: 137, contracts: { vault: '0x15bb' }, timing: { deposit: { seconds: 38 }, withdrawal: { seconds: 34 } } },
  { id: 'bsc', name: 'BNB Smart Chain', chainId: 56, contracts: { vault: '0x53f1' }, timing: { deposit: { seconds: 10 }, withdrawal: { seconds: 20 } } },
  { id: 'wax', name: 'WAX', kind: 'antelope', domain: WAX, contracts: { vault: 'bridge.alcor' }, timing: { deposit: { seconds: 50 }, withdrawal: { seconds: 107 } } },
  { id: 'xpr', name: 'XPR Network', kind: 'antelope', domain: XPR, contracts: { vault: 'bridge.alcor' }, timing: { deposit: { seconds: 178 }, withdrawal: { seconds: 15 } } },
  { id: 'vaulta', name: 'Vaulta', kind: 'antelope', domain: VAULTA, contracts: { vault: 'bridge.alcor' }, timing: { deposit: { seconds: 6 }, withdrawal: { seconds: 12 } } },
];

const route = (symbol: string, precision: number, from: string, to: string, min: string, max: string | null, how: PlanRoute['how'] = {}): PlanRoute => ({
  symbol, precision, from, to, via: from !== 'telos' && to !== 'telos' ? 'telos' : null, open: true, min, max, how,
});
/** Both ways between Telos and `chain`, and on an Antelope chain the token's contract there. */
const both = (symbol: string, precision: number, chain: string, min: string, contract?: string, token?: string): PlanRoute[] => [
  route(symbol, precision, chain, 'telos', min, null, contract ? { transfer: { contract } } : { deposit: { token: token ?? '0x0' } }),
  route(symbol, precision, 'telos', chain, min, null),
];
/** A hop's row, through Telos. */
const hop = (symbol: string, precision: number, from: string, to: string, min: string, contract?: string): PlanRoute =>
  route(symbol, precision, from, to, min, null, contract ? { transfer: { contract } } : { deposit: { token: '0x0' } });

const routes: PlanRoute[] = [
  ...both('POL', 8, 'polygon', '100000000', undefined, '0x0000000000000000000000000000000000000000'),
  route('BNB', 8, 'telos', 'bsc', '10000', '709070744'),
  ...both('POL', 8, 'wax', '100000000', 'wrap.alcor'),
  ...both('XPR', 4, 'xpr', '100000', 'eosio.token'),
  ...both('USDC', 6, 'xpr', '1000000', 'wrap.alcor'),
  ...both('USDC', 6, 'vaulta', '1000000', 'wrap.alcor'),
  ...both('A', 4, 'vaulta', '100000', 'core.vaulta'),
  ...both('USDT', 6, 'bsc', '1000000', undefined, '0x55d3'),
  ...both('USDT', 6, 'xpr', '1000000', 'wrap.alcor'),
  hop('USDC', 6, 'xpr', 'vaulta', '1000000', 'wrap.alcor'),
  hop('USDT', 6, 'xpr', 'bsc', '1000000', 'wrap.alcor'),
];

/** Every account exists but `nobody1`; tokens are at the precision their symbol has in `routes`, LOAN at 4. */
const read: ChainReader = {
  account: async (_chain, name) => name !== 'nobody1',
  precision: async (_chain, _contract, symbol) => (symbol === 'LOAN' ? 4 : routes.find((r) => r.symbol === symbol)?.precision ?? false),
  releaseFee: async () => null,
};

/** A quote of `output` at `decimals`, its transfers spending `quantity`, the least at 99.5%. */
const swapOf = (output: string, decimals: number, pools: number[], transfers: Quote['transfers'] = [], priceImpact = '0.5'): Quote => ({
  output, decimals, priceImpact, pools, transfers,
});

/** Answers keyed `<chain> <input> <output>`; any other pair has no path. */
const quoter = (answers: Record<string, Quote | ((amount: string) => Quote)>): Quoter => async (chain, input, output, amount) => {
  const a = answers[`${chain} ${input} ${output}`];
  return typeof a === 'function' ? a(amount) : a ?? null;
};

/** The transfers a plan has its user sign, as written. */
type Sent = { account: string; name: string; data: { from: string; to: string; quantity: string; memo: string } };
const sent = (actions: { name: string }[]): Sent[] => actions.filter((a) => a.name === 'transfer') as Sent[];

/** route.alcor's swap on a chain, asked of the same answers as any other. */
const onChain = (quote: Quoter): RouteQuoter => (chain, input, output, amount, slippageBps) =>
  quote(chain, `${input.symbol.toLowerCase()}-${input.contract}`, `${output.symbol.toLowerCase()}-${output.contract}`,
    decimalAmount(amount, input.precision), 'route.alcor', slippageBps);

const ctx = (quote: Quoter, over: Partial<PlanContext> = {}): PlanContext => ({
  routes, chains, settlement: { bridge: 'bridge.alcor', hop: 'hop.alcor' }, quote, routeQuote: onChain(quote), read,
  usd: async () => null, now: NOW, ...over,
});
const ask = (over: Partial<PlanRequest> = {}): PlanRequest => ({
  from: 'polygon:POL', to: 'bsc:BNB', amount: '1233', recipient: USER, sender: USER,
  slippageBps: 50, deadlineSeconds: 1800, ...over,
});

const pool108 = quoter({ 'telos pol-wrap.alcor bnb-wrap.alcor': swapOf('0.15495725', 8, [108]) });

/** XPR on XPR Network: into USDC there (two legs), then USDC into A on Vaulta, or XPR into A on Telos. */
const xprToA = (xprUsdc = '2.780409', onTelos = '13.5499') => quoter({
  'xpr xpr-eosio.token usdc-wrap.alcor': swapOf(xprUsdc, 6, [15, 11708, 11710], [
    { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '826.1100 XPR', memo: 'swapexactin#15,11708#<account>#1.853606 USDC@wrap.alcor#0' },
    { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '406.8900 XPR', memo: 'swapexactin#11710#<account>#0.912969 USDC@wrap.alcor#0' },
  ], '0.34'),
  'vaulta usdc-wrap.alcor a-core.vaulta': swapOf('26.6841', 4, [728], [], '0.46'),
  'telos xpr-wrap.alcor a-wrap.alcor': swapOf(onTelos, 4, [109, 107], [], '10'),
});

test('Polygon POL to BSC BNB, swapped on Telos', async () => {
  const plan = await swapPlan(ask({ recipient: USER.toUpperCase().replace('0X', '0x') }), ctx(pool108));
  assert.equal(plan.possible, true);
  if (!plan.possible) return;
  assert.equal(plan.to.expected, '0.15495725');
  assert.equal(plan.to.least, '0.15418246', 'the quote less half a percent, rounded down');
  assert.equal(plan.memo, `56:${USER}|0.15418246 BNB@wrap.alcor|${DEADLINE}|137:${USER}`);
  assert.deepEqual(plan.sign, {
    kind: 'deposit', chain: 'polygon', vault: '0x15bb', token: '0x0000000000000000000000000000000000000000',
    telosTo: 'route.alcor', refundTo: USER, memo: plan.memo,
  });
  assert.equal(plan.swaps.length, 1);
  assert.deepEqual(plan.swaps[0].pools, [108]);
  assert.equal(plan.leftover, null);
  assert.equal(plan.release, 'user');
  assert.equal(plan.eta.seconds, 38 + 5 + 20);
  assert.equal(plan.from.raw, '123300000000');
});

test('from WAX the vault transfer carries route.alcor and the memo, the way back a WAX account', async () => {
  const plan = await swapPlan(ask({ from: 'wax:POL', sender: 'alice' }), ctx(pool108));
  assert.equal(plan.possible, true);
  if (!plan.possible) return;
  assert.equal(plan.back, `${WAX}:alice`);
  assert.deepEqual(plan.sign, {
    kind: 'actions', chain: 'wax',
    actions: [{
      account: 'wrap.alcor', name: 'transfer',
      data: { from: 'alice', to: 'bridge.alcor', quantity: '1233.00000000 POL', memo: `route.alcor:${plan.memo}` },
    }],
  });
});

test('XPR to Vaulta A: swapped into USDC on XPR, hopped, swapped into A on Vaulta — it beats the Telos pools', async () => {
  const plan = await swapPlan(ask({ from: 'xpr:XPR', to: 'vaulta:A', sender: 'erin', recipient: 'bob' }), ctx(xprToA()));
  assert.equal(plan.possible, true);
  if (!plan.possible) return;
  assert.equal(plan.to.expected, '26.6841');
  assert.equal(plan.to.least, '26.5506');
  assert.equal(plan.to.contract, 'core.vaulta');
  assert.deepEqual(plan.carried, { symbol: 'USDC', amount: '2.766575' }, 'what crosses is the least of the swap on XPR');
  assert.deepEqual(plan.leftover, { chain: 'xpr', asset: '0.013834 USDC', contract: 'wrap.alcor' });
  assert.deepEqual(plan.swaps.map((s) => [s.chain, s.by]), [['xpr', 'sender'], ['vaulta', 'route.alcor']]);
  assert.equal(plan.memo, `bob|26.5506 A@core.vaulta|${DEADLINE}`);
  assert.equal(plan.back, 'bob', 'never swapped, the USDC goes to the recipient on Vaulta');
  assert.equal(plan.sign.kind, 'actions');
  if (plan.sign.kind !== 'actions') return;
  assert.deepEqual(sent(plan.sign.actions).map((a) => [a.account, a.data.to, a.data.quantity, a.data.memo]), [
    ['eosio.token', 'swap.alcor', '826.1100 XPR', 'swapexactin#15,11708#erin#1.853606 USDC@wrap.alcor#0'],
    ['eosio.token', 'swap.alcor', '406.8900 XPR', 'swapexactin#11710#erin#0.912969 USDC@wrap.alcor#0'],
    ['wrap.alcor', 'bridge.alcor', '2.766575 USDC', `hop.alcor:${VAULTA}:route.alcor|${XPR}:erin|${plan.memo}`],
  ]);
  assert.equal(plan.release, 'relayer');
  assert.equal(plan.eta.seconds, 0 + 178 + 12 + 5);
  assert.equal(plan.priceImpact, '0.80');
});

test('a split Alcor chains through an order book is asked again for pools alone', async () => {
  const clean = xprToA();
  const books: boolean[] = [];
  // Alcor's split for a big swap: a pool leg buys USDT, which book.alcor then sells from the receiver.
  const chained: Quoter = async (chain, input, output, amount, receiver, slippageBps, withBooks = true) => {
    if (chain === 'xpr' && input === 'xpr-eosio.token' && output === 'usdc-wrap.alcor') {
      books.push(withBooks);
      if (withBooks) {
        return swapOf('2.780409', 6, [15, 11708, 11710], [
          { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '826.1100 XPR', memo: 'swapexactout#15,11708#<account>#1.853606 USDT@wrap.alcor#0' },
          { tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '1.853606 USDT', memo: 'swap#4#1853000' },
          { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '406.8900 XPR', memo: 'swapexactin#11710#<account>#0.912969 USDC@wrap.alcor#0' },
        ]);
      }
    }
    return clean(chain, input, output, amount, receiver, slippageBps);
  };
  const plan = await swapPlan(ask({ from: 'xpr:XPR', to: 'vaulta:A', sender: 'erin', recipient: 'bob' }), ctx(chained));
  assert.equal(plan.possible, true);
  if (!plan.possible || plan.sign.kind !== 'actions') return;
  assert.deepEqual(books, [true, false]);
  assert.deepEqual(plan.swaps.map((s) => s.chain), ['xpr', 'vaulta']);
  assert.deepEqual(sent(plan.sign.actions).slice(0, 2).map((a) => a.data.memo), [
    'swapexactin#15,11708#erin#1.853606 USDC@wrap.alcor#0',
    'swapexactin#11710#erin#0.912969 USDC@wrap.alcor#0',
  ]);
});

test('a better pool on Telos wins, and an amount under the hop\'s minimum leaves only Telos', async () => {
  const telosBetter = await swapPlan(ask({ from: 'xpr:XPR', to: 'vaulta:A', sender: 'erin', recipient: 'bob' }), ctx(xprToA(undefined, '30.0000')));
  assert.equal(telosBetter.possible, true);
  if (!telosBetter.possible) return;
  assert.deepEqual(telosBetter.swaps.map((s) => s.chain), ['telos']);
  assert.equal(telosBetter.memo, `${VAULTA}:bob|29.8500 A@wrap.alcor|${DEADLINE}|${XPR}:erin`);

  const smallQuotes = quoter({
    'xpr xpr-eosio.token usdc-wrap.alcor': swapOf('0.902', 6, [11710], [
      { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '400.0000 XPR', memo: 'swapexactin#11710#<account>#0.897490 USDC@wrap.alcor#0' },
    ]),
    'vaulta usdc-wrap.alcor a-core.vaulta': swapOf('8.7000', 4, [728]),
    'telos xpr-wrap.alcor a-wrap.alcor': swapOf('12.0000', 4, [109, 107]),
  });
  const small = await swapPlan(ask({ from: 'xpr:XPR', to: 'vaulta:A', amount: '400', sender: 'erin', recipient: 'bob' }), ctx(smallQuotes));
  assert.equal(small.possible, true);
  if (!small.possible) return;
  assert.deepEqual(small.swaps.map((s) => s.chain), ['telos'], 'under 1 USDC does not hop, 400 XPR crosses as it is');
});

test("from Telos through book.alcor: the market says what the leg buys, and a balance row opens first", async () => {
  const quote = quoter({
    'telos usdc-wrap.alcor a-wrap.alcor': swapOf('19.6444', 4, [], [
      { tokenContract: 'wrap.alcor', to: 'book.alcor', quantity: '2.000000 USDC', memo: 'swap#9#195461' },
    ]),
  });
  const token = (id: number, symbol: string, precision: number) => ({ id, contract: 'wrap.alcor', symbol, precision });
  const book = (base: string) => ({
    account: 'book.alcor', depth: async () => [],
    markets: async () => [{ id: 9, base: token(4, base, 4), quote: token(1, 'USDC', 6), lot: 1n, takerBps: 0n }],
  });
  const plan = await swapPlan(ask({ from: 'telos:USDC', to: 'vaulta:A', amount: '2', sender: 'alice', recipient: 'bob' }), ctx(quote, { books: { telos: book('A') } }));
  assert.equal(plan.possible, true);
  if (!plan.possible || plan.sign.kind !== 'actions') return;
  assert.deepEqual(plan.sign.actions[0], { account: 'wrap.alcor', name: 'open', data: { owner: 'alice', symbol: '4,A', ram_payer: 'alice' } });
  assert.deepEqual(sent(plan.sign.actions).map((a) => [a.data.to, a.data.quantity, a.data.memo]), [
    ['book.alcor', '2.000000 USDC', 'swap#9#195461'],
    ['bridge.alcor', '19.5461 A', `${VAULTA}:bob`],
  ]);
  const wrong = await swapPlan(ask({ from: 'telos:USDC', to: 'vaulta:A', amount: '2', sender: 'alice', recipient: 'bob' }), ctx(quote, { books: { telos: book('XPR') } }));
  assert.equal(wrong.possible, false, 'a market that does not buy A');
  const none = await swapPlan(ask({ from: 'telos:USDC', to: 'vaulta:A', amount: '2', sender: 'alice', recipient: 'bob' }), ctx(quote));
  assert.equal(none.possible, false, 'no book to read: the leg is not taken');
});

test('from WAX through book.alcor there: WAX into USDT by the book, then USDT crosses on', async () => {
  // Alcor's router on WAX sends WAX into USDT through book.alcor (2026-11-28: 10 000 WAX at 99% of the market);
  // with the book read on Telos alone, that way was refused and a worse one through SOL won.
  const quote = quoter({
    'wax wax-eosio.token usdt-wrap.alcor': swapOf('33.977000', 6, [], [
      { tokenContract: 'eosio.token', to: 'book.alcor', quantity: '10000.00000000 WAX', memo: 'swap#1#33640594' },
    ]),
  });
  const waxBook = {
    account: 'book.alcor',
    markets: async () => [{
      id: 1, base: { id: 1, contract: 'eosio.token', symbol: 'WAX', precision: 8 },
      quote: { id: 2, contract: 'wrap.alcor', symbol: 'USDT', precision: 6 }, lot: 1n, takerBps: 0n,
    }],
  };
  const withUsdt = [...routes, ...both('USDT', 6, 'wax', '1000000', 'wrap.alcor'), hop('USDT', 6, 'wax', 'bsc', '1000000', 'wrap.alcor')];
  const readWax: ChainReader = { ...read, precision: async (chain, contract, symbol) => (symbol === 'WAX' ? 8 : read.precision(chain, contract, symbol)) };
  const request = ask({ from: 'wax:WAX@eosio.token', to: 'bsc:USDT', amount: '10000', sender: 'alice', recipient: USER });

  const plan = await swapPlan(request, ctx(quote, { routes: withUsdt, read: readWax, books: { wax: waxBook } }));
  assert.equal(plan.possible, true);
  if (!plan.possible || plan.sign.kind !== 'actions') return;
  assert.equal(plan.carried.symbol, 'USDT');
  assert.deepEqual(plan.sign.actions[0], { account: 'wrap.alcor', name: 'open', data: { owner: 'alice', symbol: '6,USDT', ram_payer: 'alice' } });
  assert.deepEqual(sent(plan.sign.actions).map((a) => [a.account, a.data.to, a.data.quantity]), [
    ['eosio.token', 'book.alcor', '10000.00000000 WAX'],
    ['wrap.alcor', 'bridge.alcor', '33.640594 USDT'],
  ]);

  const telosOnly = await swapPlan(request, ctx(quote, { routes: withUsdt, read: readWax, books: { telos: waxBook } }));
  assert.equal(telosOnly.possible, false, "Telos' book does not say what a leg into WAX's buys");
});

test('from Telos: the user swaps there and withdraws, or withdraws to route.alcor at the destination', async () => {
  const quote = quoter({
    'telos usdc-wrap.alcor a-wrap.alcor': swapOf('19.6444', 4, [115, 107], [
      { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '2.000000 USDC', memo: 'swapexactin#115,107#<account>#19.5461 A@wrap.alcor#0' },
    ]),
    'vaulta usdc-wrap.alcor a-core.vaulta': swapOf('19.2900', 4, [728]),
  });
  const plan = await swapPlan(ask({ from: 'telos:USDC', to: 'vaulta:A', amount: '2', sender: 'alice', recipient: 'bob' }), ctx(quote));
  assert.equal(plan.possible, true);
  if (!plan.possible || plan.sign.kind !== 'actions') return;
  assert.deepEqual(plan.swaps.map((s) => [s.chain, s.by]), [['telos', 'sender']]);
  assert.deepEqual(sent(plan.sign.actions).map((a) => [a.account, a.data.to, a.data.quantity, a.data.memo]), [
    ['wrap.alcor', 'swap.alcor', '2.000000 USDC', 'swapexactin#115,107#alice#19.5461 A@wrap.alcor#0'],
    ['wrap.alcor', 'bridge.alcor', '19.5461 A', `${VAULTA}:bob`],
  ]);
  assert.equal(plan.to.least, '19.5461');

  const vaultaBetter = quoter({ 'vaulta usdc-wrap.alcor a-core.vaulta': swapOf('26.0000', 4, [728]) });
  const far = await swapPlan(ask({ from: 'telos:USDC', to: 'vaulta:A', amount: '2', sender: 'alice', recipient: 'bob' }), ctx(vaultaBetter));
  assert.equal(far.possible, true);
  if (!far.possible || far.sign.kind !== 'actions') return;
  assert.deepEqual(sent(far.sign.actions).map((a) => [a.data.to, a.data.quantity, a.data.memo]), [
    ['bridge.alcor', '2.000000 USDC', `${VAULTA}:route.alcor:0:bob|25.8700 A@core.vaulta|${DEADLINE}`],
  ]);
});

test('swapped at the source only: XPR into USDT on XPR, hopped to BSC', async () => {
  const quote = quoter({
    'xpr xpr-eosio.token usdt-wrap.alcor': swapOf('2.79', 6, [11711], [
      { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '1233.0000 XPR', memo: 'swapexactin#11711#<account>#2.776050 USDT@wrap.alcor#0' },
    ]),
  });
  const plan = await swapPlan(ask({ from: 'xpr:XPR', to: 'bsc:USDT', sender: 'erin' }), ctx(quote));
  assert.equal(plan.possible, true);
  if (!plan.possible || plan.sign.kind !== 'actions') return;
  assert.equal(plan.memo, null);
  assert.equal(plan.to.least, '2.77605');
  assert.equal(sent(plan.sign.actions)[1].data.memo, `hop.alcor:56:${USER}|${XPR}:erin`);
  assert.equal(plan.release, 'user');
});

test('a courier fee on the last leg to an EVM chain: in its memo, out of what the recipient gets', async () => {
  const swapped = await swapPlan(ask({ courierFee: '250000' }), ctx(pool108));
  assert.equal(swapped.possible, true);
  if (!swapped.possible) return;
  assert.equal(swapped.memo, `56:${USER}:250000|0.15418246 BNB@wrap.alcor|${DEADLINE}|137:${USER}`, 'the swap on Telos delivers with it');
  assert.equal(swapped.to.expected, '0.15245725');
  assert.equal(swapped.to.least, '0.15168246');
  assert.equal(swapped.courierFee, '0.0025');
  assert.equal(swapped.release, 'courier');

  const quote = quoter({
    'xpr xpr-eosio.token usdt-wrap.alcor': swapOf('2.79', 6, [11711], [
      { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '1233.0000 XPR', memo: 'swapexactin#11711#<account>#2.776050 USDT@wrap.alcor#0' },
    ]),
  });
  const hopped = await swapPlan(ask({ from: 'xpr:XPR', to: 'bsc:USDT', sender: 'erin', courierFee: '30000' }), ctx(quote));
  assert.equal(hopped.possible, true);
  if (!hopped.possible || hopped.sign.kind !== 'actions') return;
  assert.equal(sent(hopped.sign.actions)[1].data.memo, `hop.alcor:56:${USER}:30000|${XPR}:erin`, 'the hop\'s leg out carries it, its way back none');
  assert.equal(hopped.to.least, '2.74605');
  assert.equal(hopped.release, 'courier');

  const zero = await swapPlan(ask({ courierFee: '0' }), ctx(pool108));
  assert.equal(zero.possible && zero.release, 'user', 'a fee of 0 is no fee');
  assert.equal(zero.possible && zero.memo, `56:${USER}|0.15418246 BNB@wrap.alcor|${DEADLINE}|137:${USER}`);

  const atFloor = await swapPlan(ask({ from: 'xpr:XPR', to: 'bsc:USDT', sender: 'erin', courierFee: '1776050' }), ctx(quote));
  assert.equal(atFloor.possible && atFloor.to.least, '1', 'the recipient gets BSC\'s minimum exactly');
  const under = await swapPlan(ask({ from: 'xpr:XPR', to: 'bsc:USDT', sender: 'erin', courierFee: '1776051' }), ctx(quote));
  assert.equal(under.possible, false, 'a unit more and the hop does not go');
  const underOnTelos = await swapPlan(ask({ courierFee: '15408247' }), ctx(pool108));
  assert.match((underOnTelos as { reason: string }).reason, /least out less the courier's fee, 0.00009999 BNB, is under/);

  await assert.rejects(swapPlan(ask({ from: 'xpr:XPR', to: 'vaulta:A', sender: 'erin', recipient: 'bob', courierFee: '1' }), ctx(xprToA())), /to Vaulta the bridge's relayer delivers it/);
  await assert.rejects(swapPlan(ask({ courierFee: '0.5' }), ctx(pool108)), /whole number of canonical units/);
});

test('any token on an Antelope chain, named with its contract', async () => {
  const quote = quoter({
    'xpr loan-loan.token usdc-wrap.alcor': swapOf('5', 6, [9], [
      { tokenContract: 'loan.token', to: 'swap.alcor', quantity: '100.0000 LOAN', memo: 'swapexactin#9#<account>#4.975000 USDC@wrap.alcor#0' },
    ]),
    'vaulta usdc-wrap.alcor a-core.vaulta': swapOf('48', 4, [728]),
  });
  const plan = await swapPlan(ask({ from: 'xpr:LOAN@loan.token', to: 'vaulta:A', amount: '100', sender: 'erin', recipient: 'bob' }), ctx(quote));
  assert.equal(plan.possible, true);
  await assert.rejects(swapPlan(ask({ from: 'xpr:LOAN', to: 'vaulta:A', amount: '100', sender: 'erin', recipient: 'bob' }), ctx(quote)), /name its contract/);
});

test('the swap at the source only goes to venues the plan knows, and must spend all of the input', async () => {
  const stranger = quoter({
    'xpr xpr-eosio.token usdc-wrap.alcor': swapOf('2.78', 6, [1], [
      { tokenContract: 'eosio.token', to: 'thief', quantity: '1233.0000 XPR', memo: 'swapexactin#1#<account>#2.766100 USDC@wrap.alcor#0' },
    ]),
    'vaulta usdc-wrap.alcor a-core.vaulta': swapOf('26', 4, [728]),
  });
  const r = ask({ from: 'xpr:XPR', to: 'vaulta:A', sender: 'erin', recipient: 'bob' });
  assert.match((await swapPlan(r, ctx(stranger)) as { reason: string }).reason, /no pool path|not a venue/);
  const short = quoter({
    'xpr xpr-eosio.token usdc-wrap.alcor': swapOf('2.78', 6, [1], [
      { tokenContract: 'eosio.token', to: 'swap.alcor', quantity: '1000.0000 XPR', memo: 'swapexactin#1#<account>#2.766100 USDC@wrap.alcor#0' },
    ]),
  });
  assert.equal((await swapPlan(r, ctx(short))).possible, false);
});

test('what cannot go now says why', async () => {
  assert.deepEqual(await swapPlan(ask(), ctx(quoter({}))), { possible: false, reason: 'no pool path from POL to BNB on Telos' });
  assert.match((await swapPlan(ask({ amount: '0.5' }), ctx(pool108)) as { reason: string }).reason, /at least 1 POL/);
  const tiny = quoter({ 'telos pol-wrap.alcor bnb-wrap.alcor': swapOf('0.00005', 8, [108]) });
  assert.match((await swapPlan(ask(), ctx(tiny)) as { reason: string }).reason, /under BNB Smart Chain's minimum/);
  const huge = quoter({ 'telos pol-wrap.alcor bnb-wrap.alcor': swapOf('9.5', 8, [108]) });
  assert.match((await swapPlan(ask(), ctx(huge)) as { reason: string }).reason, /at most 7.09070744 BNB/);
  assert.match((await swapPlan(ask({ to: 'bsc:WAX' }), ctx(pool108)) as { reason: string }).reason, /no way from POL on Polygon PoS to WAX/);
  assert.match((await swapPlan(ask({ to: 'polygon:POL' }), ctx(pool108)) as { reason: string }).reason, /swap on Alcor there|plain crossing/);
  assert.match((await swapPlan(ask({ from: 'xpr:USDC', to: 'vaulta:USDC', sender: 'alice', recipient: 'bob' }), ctx(pool108)) as { reason: string }).reason, /plain crossing or a hop/);
  const closed = routes.map((x) => (x.symbol === 'BNB' ? { ...x, open: false, reason: 'BNB Smart Chain pays no BNB withdrawals now' } : x));
  assert.deepEqual(await swapPlan(ask(), ctx(pool108, { routes: closed })), { possible: false, reason: 'BNB Smart Chain pays no BNB withdrawals now' });
});

test('Alcor failing on every way is an error, on some ways it is not', async () => {
  const down: Quoter = async () => { throw new Error('getRoute: 502'); };
  await assert.rejects(swapPlan(ask(), ctx(down)), /502/);
  const vaultaDown: Quoter = async (chain, ...rest) => {
    if (chain === 'vaulta') throw new Error('getRoute: 502');
    return xprToA()(chain, ...rest);
  };
  const plan = await swapPlan(ask({ from: 'xpr:XPR', to: 'vaulta:A', sender: 'erin', recipient: 'bob' }), ctx(vaultaDown));
  assert.equal(plan.possible, true);
  if (plan.possible) assert.deepEqual(plan.swaps.map((s) => s.chain), ['telos']);
});

test('a request the front end got wrong is refused', async () => {
  await assert.rejects(swapPlan(ask({ from: 'POL' }), ctx(pool108)), PlanRefused);
  await assert.rejects(swapPlan(ask({ recipient: 'alice' }), ctx(pool108)), /0x address/);
  await assert.rejects(swapPlan(ask({ recipient: `0x${'0'.repeat(40)}` }), ctx(pool108)), /non-zero/);
  await assert.rejects(swapPlan(ask({ amount: '1.123456789' }), ctx(pool108)), /at most 8 places/);
  await assert.rejects(swapPlan(ask({ slippageBps: 0 }), ctx(pool108)), /slippageBps/);
  await assert.rejects(swapPlan(ask({ to: 'solana:SOL' }), ctx(pool108)), /no chain solana/);
  await assert.rejects(swapPlan(ask({ to: 'bsc:BNB@wrap.alcor' }), ctx(pool108)), /symbol alone/);
});

test('the recipient must take the delivery: an account that exists, not the bridge\'s own', async () => {
  const withBnb = [...routes, ...both('BNB', 8, 'wax', '10000', 'wrap.alcor')];
  const toWax = (recipient: string, lookup = read) =>
    swapPlan(ask({ to: 'wax:BNB', recipient }), ctx(pool108, { routes: withBnb, read: lookup }));
  assert.equal((await toWax('alice')).possible, true);
  assert.deepEqual(await toWax('nobody1'), { possible: false, reason: 'nobody1 does not exist on WAX: create the account first' });
  assert.match((await toWax('bridge.alcor') as { reason: string }).reason, /bridge's own account on WAX/);
  assert.match((await toWax('route.alcor') as { reason: string }).reason, /bridge's own account on WAX/);
  assert.match((await toWax('wrap.alcor') as { reason: string }).reason, /bridge's own account on WAX/);
  assert.deepEqual(await toWax('alice', { ...read, account: async () => null }), { possible: false, reason: 'cannot check now that alice exists on WAX' });

  const vault = '0x53f1000000000000000000000000000000000001';
  const bscVault = chains.map((c) => (c.id === 'bsc' ? { ...c, contracts: { vault } } : c));
  const toVault = await swapPlan(ask({ recipient: vault.toUpperCase().replace('0X', '0x') }), ctx(pool108, { chains: bscVault }));
  assert.match((toVault as { reason: string }).reason, /bridge's own account on BNB Smart Chain/);
});

const SUI = '3856007665771390095';
const NEAR = '14338890689662875897';
const SUI_USER = `0x${'5a'.repeat(32)}`;
const SUI_USDC = '0xdba3::usdc::USDC';
/** sha256("alice.near"), as the NEAR vault spells the account on Telos. */
const ALICE_NEAR = '0x2dd5dda540767b3a1aa33544bcba38042f4df6de9bddb46798b29481c842c558';
const thirtyTwo: PlanChain[] = [
  ...chains,
  { id: 'sui', name: 'Sui', kind: 'sui', domain: SUI, contracts: { vault: '0x9ed7' }, timing: { deposit: { seconds: 20 }, withdrawal: { seconds: 30 } } },
  { id: 'near', name: 'NEAR', kind: 'near', domain: NEAR, contracts: { vault: 'alcor-bridge.near' }, timing: { deposit: { seconds: 8 }, withdrawal: { seconds: 25 } } },
];
const thirtyTwoRoutes: PlanRoute[] = [
  ...routes,
  route('USDC', 6, 'sui', 'telos', '1000000', null, { deposit: { token: null, coinType: SUI_USDC } }),
  route('USDC', 6, 'telos', 'sui', '1000000', null),
  route('USDT', 6, 'near', 'telos', '1000000', null, { deposit: { token: null, nearToken: 'usdt.tether-token.near' } }),
  route('USDT', 6, 'telos', 'near', '1000000', null),
  ...both('USDC', 6, 'wax', '1000000', 'wrap.alcor'),
  hop('USDC', 6, 'sui', 'xpr', '1000000'),
];

test('to NEAR as it arrives: the withdrawal names the account, so anyone may release it for the owner (NE-3)', async () => {
  const quote = quoter({ 'telos usdc-wrap.alcor usdt-wrap.alcor': swapOf('9.990000', 6, [118], [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#118#<account>#9.940050 USDT@wrap.alcor#0' },
  ]) });
  const plan = await swapPlan(ask({ from: 'telos:USDC', to: 'near:USDT', amount: '10', sender: 'alice', recipient: 'alice.near' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
  if (!plan.possible || plan.sign.kind !== 'actions') return assert.fail(JSON.stringify(plan));
  assert.equal(sent(plan.sign.actions).at(-1)!.data.memo, `${NEAR}:${ALICE_NEAR}:0:alice.near`);
});

test('from Sui: USDC hopped to XPR and swapped into XPR there; the deposit names the coin type', async () => {
  const quote = quoter({ 'xpr usdc-wrap.alcor xpr-eosio.token': swapOf('3600.0000', 4, [11710]) });
  const plan = await swapPlan(ask({ from: 'sui:USDC', to: 'xpr:XPR', amount: '10', sender: SUI_USER.toUpperCase().replace('0X', '0x'), recipient: 'bob' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));
  assert.equal(plan.possible, true);
  if (!plan.possible) return;
  assert.equal(plan.memo, `bob|3582.0000 XPR@eosio.token|${DEADLINE}`);
  assert.deepEqual(plan.sign, {
    kind: 'deposit', chain: 'sui', vault: '0x9ed7', token: null, coinType: SUI_USDC,
    telosTo: 'hop.alcor', refundTo: SUI_USER, memo: `${XPR}:route.alcor|${SUI}:${SUI_USER}|${plan.memo}`,
  });
  assert.equal(plan.release, 'relayer');
});

test('to NEAR: WAX USDC swapped into USDT on Telos, delivered to the sha256 of the account id', async () => {
  const quote = quoter({ 'telos usdc-wrap.alcor usdt-wrap.alcor': swapOf('9.990000', 6, [118]) });
  const plan = await swapPlan(ask({ from: 'wax:USDC', to: 'near:USDT', amount: '10', sender: 'alice', recipient: 'alice.near' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));
  assert.equal(plan.possible, true);
  if (!plan.possible) return;
  // the account id after the leg's zero fee, so anyone may release it for the owner
  assert.equal(plan.memo, `${NEAR}:${ALICE_NEAR}:0:alice.near|9.940050 USDT@wrap.alcor|${DEADLINE}|${WAX}:alice`);
  assert.equal(plan.to.recipient, 'alice.near');
  assert.equal(plan.release, 'user');

  // an implicit account (64 hex) from Sui: with its id the order would pass 256 bytes, so it goes without
  const implicit = 'ab'.repeat(32);
  const far = await swapPlan(ask({ from: 'sui:USDC', to: 'near:USDT', amount: '10', sender: SUI_USER, recipient: implicit }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));
  assert.equal(far.possible, true, JSON.stringify(far));
  if (!far.possible) return;
  assert.equal(far.memo, `${NEAR}:0x${createHash('sha256').update(implicit).digest('hex')}|9.940050 USDT@wrap.alcor|${DEADLINE}|${SUI}:${SUI_USER}`);

  const nowhere = await swapPlan(ask({ from: 'wax:USDC', to: 'near:USDT', amount: '10', sender: 'alice', recipient: 'nobody1' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));
  assert.deepEqual(nowhere, { possible: false, reason: 'nobody1 does not exist on NEAR: create the account first' });
  await assert.rejects(swapPlan(ask({ from: 'wax:USDC', to: 'near:USDT', amount: '10', sender: 'alice', recipient: 'Alice.NEAR' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes })), /NEAR account id/);
  await assert.rejects(swapPlan(ask({ from: 'sui:USDC', to: 'xpr:XPR', amount: '10', sender: `0x${'0'.repeat(64)}`, recipient: 'bob' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes })), /non-zero 0x address/);
});

const TON = '1703391080095596199';
const TON_USER = `0x${'ab'.repeat(32)}`;
const tonChains: PlanChain[] = [
  ...thirtyTwo,
  { id: 'ton', name: 'TON', kind: 'ton', domain: TON, contracts: { vault: '0:4c7e' }, timing: { deposit: { seconds: 15 }, withdrawal: { seconds: 40 } } },
];
const tonRoutes: PlanRoute[] = [...thirtyTwoRoutes, route('GRAM', 9, 'telos', 'ton', '100000000', null)];
/** GRAM at 9 places, as on Telos; every other token as `read` has it. */
const tonRead: ChainReader = { ...read, precision: async (chain, contract, symbol) => (symbol === 'GRAM' ? 9 : read.precision(chain, contract, symbol)) };
const toGram = quoter({ 'telos usdc-wrap.alcor gram-wrap.alcor': swapOf('10.780000000', 9, []) });
const tonCtx = (quote: Quoter) => ctx(quote, { chains: tonChains, routes: tonRoutes, read: tonRead });
const toTon = (over: Partial<PlanRequest> = {}) =>
  ask({ from: 'wax:USDC', to: 'ton:GRAM', amount: '13', sender: 'alice', recipient: TON_USER, slippageBps: 500, ...over });

test('to TON: the courier delivers a last leg that pays it, the fee in the leg and out of what arrives', async () => {
  const plan = await swapPlan(toTon({ courierFee: '50000000' }), tonCtx(toGram));
  assert.equal(plan.possible, true, JSON.stringify(plan));
  if (!plan.possible) return;
  // 10.78 GRAM less 5% is 10.241; the courier's 0.05 GRAM comes out of it
  assert.equal(plan.memo, `${TON}:${TON_USER}:50000000|10.241000000 GRAM@wrap.alcor|${DEADLINE}|${WAX}:alice`);
  assert.equal(plan.to.least, '10.191');
  assert.equal(plan.courierFee, '0.05');
  assert.equal(plan.release, 'courier');

  const own = await swapPlan(toTon(), tonCtx(toGram));
  assert.equal(own.possible && own.release, 'user', 'no fee: the recipient releases it');
  assert.equal(own.possible && own.memo, `${TON}:${TON_USER}|10.241000000 GRAM@wrap.alcor|${DEADLINE}|${WAX}:alice`);
});

test('a TON recipient in any of its forms is the account on the basechain', async () => {
  const account = new Address(0, Buffer.from('ab'.repeat(32), 'hex'));
  for (const recipient of [account.toString({ bounceable: false }), account.toString({ bounceable: true }), account.toRawString(), TON_USER.toUpperCase().replace('0X', '0x')]) {
    const plan = await swapPlan(toTon({ recipient }), tonCtx(toGram));
    assert.equal(plan.possible && plan.to.recipient, TON_USER, recipient);
  }
  const master = new Address(-1, Buffer.from('ab'.repeat(32), 'hex')).toString();
  await assert.rejects(swapPlan(toTon({ recipient: master }), tonCtx(toGram)), /basechain only/);
  await assert.rejects(swapPlan(toTon({ recipient: 'UQnot-an-address' }), tonCtx(toGram)), /not a TON address/);
  await assert.rejects(swapPlan(toTon({ recipient: `0x${'0'.repeat(64)}` }), tonCtx(toGram)), /non-zero address/);
});

test('to NEAR the courier needs the account in the withdrawal, its fee before it', async () => {
  const quote = quoter({ 'telos usdc-wrap.alcor usdt-wrap.alcor': swapOf('9.990000', 6, [118], [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#118#<account>#9.940050 USDT@wrap.alcor#0' },
  ]) });
  const at = (over: Partial<PlanRequest>) => swapPlan(ask({ to: 'near:USDT', amount: '10', recipient: 'alice.near', courierFee: '15613', ...over }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));

  // withdrawn from Telos after the user's own swap
  const withdrawn = await at({ from: 'telos:USDC', sender: 'alice' });
  if (!withdrawn.possible || withdrawn.sign.kind !== 'actions') return assert.fail(JSON.stringify(withdrawn));
  assert.equal(sent(withdrawn.sign.actions).at(-1)!.data.memo, `${NEAR}:${ALICE_NEAR}:15613:alice.near`);
  assert.equal(withdrawn.release, 'courier');

  // swapped by route.alcor on Telos
  const swapped = await at({ from: 'wax:USDC', sender: 'alice' });
  assert.equal(swapped.possible && swapped.memo, `${NEAR}:${ALICE_NEAR}:15613:alice.near|9.940050 USDT@wrap.alcor|${DEADLINE}|${WAX}:alice`);
  assert.equal(swapped.possible && swapped.release, 'courier');

  // an implicit account from Sui: the order cannot carry its id, so nobody but the wallet can release it
  const implicit = await at({ from: 'sui:USDC', sender: SUI_USER, recipient: 'ab'.repeat(32) });
  assert.equal(implicit.possible, false);
  assert.match((implicit as { reason: string }).reason, /courier releases only with the name/);
});

test('to Sui: the courier fee rides in the leg', async () => {
  const quote = quoter({ 'telos pol-wrap.alcor usdc-wrap.alcor': swapOf('2.300000', 6, [122]) });
  const plan = await swapPlan(ask({ from: 'wax:POL', to: 'sui:USDC', amount: '10', sender: 'alice', recipient: SUI_USER, courierFee: '4171' }),
    ctx(quote, { chains: thirtyTwo, routes: thirtyTwoRoutes }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
  if (!plan.possible) return;
  assert.equal(plan.memo, `${SUI}:${SUI_USER}:4171|2.288500 USDC@wrap.alcor|${DEADLINE}|${WAX}:alice`);
  assert.equal(plan.release, 'courier');
});

test('no courier fee where the courier does not deliver: to an Antelope chain, or on Telos', async () => {
  await assert.rejects(swapPlan(toTon({ to: 'telos:GRAM@wrap.alcor', recipient: 'bob', courierFee: '1' }), tonCtx(toGram)), /on Telos there is none/);
});

const SOLANA = '4983630567019438759';
const PHANTOM = '72AKmYTdAtLDr8WmNp5Ck9gCc5wzduCmcm9mFe1hXhXn';
const PHANTOM_HEX = '0x59723e9cbdcb94eec6352045e14e8393fc9ce081691102bb60313cf1459a0e09';
const withSolana: PlanChain[] = [...thirtyTwo, { id: 'solana', name: 'Solana', kind: 'solana', domain: SOLANA, contracts: { vault: '3Yktyy' }, timing: { deposit: { seconds: 30 }, withdrawal: { seconds: 120 } } }];
const solanaRoutes: PlanRoute[] = [...thirtyTwoRoutes, route('USDC', 6, 'telos', 'solana', '1000000', null), route('USDC', 6, 'solana', 'telos', '1000000', null),
  route('SOL', 8, 'telos', 'solana', '1000000', null)];
/** The Solana relayer's fees to a new token account, as the courier's deploy file has them: 0.0002 SOL, 0.5 USDC. */
const solRead: ChainReader = {
  ...read,
  precision: async (chain, contract, symbol) => (symbol === 'SOL' ? 8 : read.precision(chain, contract, symbol)),
  releaseFee: async (chain, symbol) => (chain !== 'solana' ? null : symbol === 'SOL' ? 20_000n : symbol === 'USDC' ? 500_000n : null),
};

test("to Solana: swapped on Telos, the last leg names the address in hex with the relayer's fee", async () => {
  const quote = quoter({ 'telos usdc-wrap.alcor sol-wrap.alcor': swapOf('0.07000000', 8, [130], [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#130#<account>#0.06965000 SOL@wrap.alcor#0' },
  ]) });
  const plan = await swapPlan(ask({ from: 'telos:USDC', to: 'solana:SOL', amount: '10', sender: 'alice', recipient: PHANTOM, courierFee: '20000' }),
    ctx(quote, { chains: withSolana, routes: solanaRoutes, read: solRead }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
  if (!plan.possible || plan.sign.kind !== 'actions') return assert.fail(JSON.stringify(plan));
  const memo = sent(plan.sign.actions).at(-1)!.data.memo;
  assert.equal(memo, `${SOLANA}:${PHANTOM_HEX}:20000`, 'a withdrawal from Telos: the leg, its fee the relayer\'s');
  assert.equal(plan.to.recipient, PHANTOM);
  assert.equal(plan.release, 'relayer');
});

test("to Solana: refused without the relayer's fee, or with an address that is not one", async () => {
  const quote = quoter({ 'telos usdc-wrap.alcor sol-wrap.alcor': swapOf('0.07000000', 8, [130], [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#130#<account>#0.06965000 SOL@wrap.alcor#0' },
  ]) });
  const go = (o: object) => swapPlan(ask({ from: 'telos:USDC', to: 'solana:SOL', amount: '10', sender: 'alice', ...o }), ctx(quote, { chains: withSolana, routes: solanaRoutes, read: solRead }));
  await assert.rejects(go({ recipient: PHANTOM }), /pays the relayer/);
  await assert.rejects(go({ recipient: PHANTOM.toLowerCase(), courierFee: '20000' }), /Solana address/);
  await assert.rejects(go({ recipient: PHANTOM_HEX, courierFee: '20000' }), /Solana address/);
});

test("to Solana: the program and its vault are the bridge's own, never a recipient", async () => {
  const program = PHANTOM;
  const chains = withSolana.map((c) => (c.id === 'solana' ? { ...c, contracts: { vault: program } } : c));
  const quote = quoter({ 'telos usdc-wrap.alcor sol-wrap.alcor': swapOf('0.07000000', 8, [130], [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#130#<account>#0.06965000 SOL@wrap.alcor#0' },
  ]) });
  const go = (recipient: string) => swapPlan(ask({ from: 'telos:USDC', to: 'solana:SOL', amount: '10', sender: 'alice', recipient, courierFee: '20000' }),
    ctx(quote, { chains, routes: solanaRoutes, read: solRead }));
  for (const own of [program, vaultAddress(program)]) {
    const plan = await go(own);
    assert.equal(plan.possible, false, own);
    assert.match((plan as { reason: string }).reason, /bridge's own account on Solana/);
  }
});

test("to Solana: the leg pays at least the relayer's fee to a new token account, or no plan", async () => {
  const quote = quoter({ 'telos usdc-wrap.alcor sol-wrap.alcor': swapOf('0.07000000', 8, [130], [
    { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#130#<account>#0.06965000 SOL@wrap.alcor#0' },
  ]) });
  const go = (courierFee: string, r: ChainReader = solRead) => swapPlan(ask({ from: 'telos:USDC', to: 'solana:SOL', amount: '10', sender: 'alice', recipient: PHANTOM, courierFee }),
    ctx(quote, { chains: withSolana, routes: solanaRoutes, read: r }));
  await assert.rejects(go('19999'), /releases SOL for 20000, not 19999/);
  assert.equal((await go('20000')).possible, true);
  const unread = await go('20000', { ...solRead, releaseFee: async () => null });
  assert.equal(unread.possible, false);
  assert.match((unread as { reason: string }).reason, /cannot read now what the relayer/);
});

test('from Solana: not planned yet, said so', async () => {
  await assert.rejects(swapPlan(ask({ from: 'solana:USDC', to: 'wax:WAX', amount: '10', sender: PHANTOM, recipient: 'bob' }),
    ctx(quoter({}), { chains: withSolana, routes: solanaRoutes })), /swap from Solana is not planned yet/);
});

const TRON = '728126428';
const TRON_USER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TRON_USER_HEX = '0xa614f803b6fd780986a42c78ec9c7f77e6ded13c';
const TRON_VAULT = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const withTron: PlanChain[] = [...thirtyTwo, { id: 'tron', name: 'Tron', kind: 'tron', domain: TRON, contracts: { vault: TRON_VAULT }, timing: { deposit: { seconds: 70 }, withdrawal: { seconds: 90 } } }];
const tronRoutes: PlanRoute[] = [...thirtyTwoRoutes, route('USDT', 6, 'telos', 'tron', '1000000', null), route('USDT', 6, 'tron', 'telos', '1000000', null)];
/** The Tron relayer's fee to a fresh address, as its deploy file would have it: 3 USDT. */
const tronRead: ChainReader = { ...read, releaseFee: async (chain, symbol) => (chain === 'tron' && symbol === 'USDT' ? 3_000_000n : null) };
const usdcToUsdt = () => quoter({ 'telos usdc-wrap.alcor usdt-wrap.alcor': swapOf('9.990000', 6, [118], [
  { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: '10.000000 USDC', memo: 'swapexactin#118#<account>#9.940000 USDT@wrap.alcor#0' },
]) });

test("to Tron: swapped on Telos, the last leg names the address's 20 bytes with the relayer's fee", async () => {
  for (const recipient of [TRON_USER, TRON_USER_HEX]) {
    const plan = await swapPlan(ask({ from: 'telos:USDC', to: 'tron:USDT', amount: '10', sender: 'alice', recipient, courierFee: '3000000' }),
      ctx(usdcToUsdt(), { chains: withTron, routes: tronRoutes, read: tronRead }));
    if (!plan.possible || plan.sign.kind !== 'actions') return assert.fail(JSON.stringify(plan));
    assert.equal(sent(plan.sign.actions).at(-1)!.data.memo, `${TRON}:${TRON_USER_HEX}:3000000`);
    assert.equal(plan.release, 'relayer');
  }
});

test("to Tron: refused without the relayer's fee, under it, or with an address that is not one", async () => {
  const go = (o: object) => swapPlan(ask({ from: 'telos:USDC', to: 'tron:USDT', amount: '10', sender: 'alice', ...o }),
    ctx(usdcToUsdt(), { chains: withTron, routes: tronRoutes, read: tronRead }));
  await assert.rejects(go({ recipient: TRON_USER }), /pays the relayer/);
  await assert.rejects(go({ recipient: TRON_USER, courierFee: '2999999' }), /releases USDT for 3000000, not 2999999/);
  await assert.rejects(go({ recipient: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u', courierFee: '3000000' }), /checksum/);
  await assert.rejects(go({ recipient: '0x' + '00'.repeat(20), courierFee: '3000000' }), /Tron address/);
});

test("to Tron: the vault is the bridge's own, never a recipient", async () => {
  const plan = await swapPlan(ask({ from: 'telos:USDC', to: 'tron:USDT', amount: '10', sender: 'alice', recipient: TRON_VAULT, courierFee: '3000000' }),
    ctx(usdcToUsdt(), { chains: withTron, routes: tronRoutes, read: tronRead }));
  assert.equal(plan.possible, false);
});

test('from Tron: not planned yet, said so', async () => {
  await assert.rejects(swapPlan(ask({ from: 'tron:USDT', to: 'wax:WAX', amount: '10', sender: TRON_USER, recipient: 'bob' }),
    ctx(quoter({}), { chains: withTron, routes: tronRoutes })), /swap from Tron is not planned yet/);
});

/** Dollars at the exchanges: A and XPR listed, the dollar tokens a dollar, anything else not priced. */
const exchanges: Record<string, number> = { A: 0.065, XPR: 0.00165, POL: 0.2, BNB: 1600, USDC: 1, USDT: 1 };
const priced = (symbol: string) => Promise.resolve(exchanges[symbol] ?? null);

/** 100 A on Vaulta into USDC there, then USDT on Telos to BSC; the swap on Vaulta gives `usdc`. */
const aToUsdt = (usdc: string) => quoter({
  'vaulta a-core.vaulta usdc-wrap.alcor': swapOf(usdc, 6, [728], [
    { tokenContract: 'core.vaulta', to: 'swap.alcor', quantity: '100.0000 A', memo: `swapexactin#728#<account>#${usdc} USDC@wrap.alcor#0` },
  ]),
  'telos usdc-wrap.alcor usdt-wrap.alcor': (amount: string) => swapOf(amount, 6, [118]),
});
const aAsk = ask({ from: 'vaulta:A', to: 'bsc:USDT', amount: '100', sender: 'alice' });

test("a swap within the tolerance of the exchanges' price goes: 100 A at $0.065 for 6.42 USDC", async () => {
  const plan = await swapPlan(aAsk, ctx(aToUsdt('6.420000'), { usd: priced }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
});

test("a swap at the source far under the exchanges' price is refused: 100 A for 1.50 USDC", async () => {
  const plan = await swapPlan(aAsk, ctx(aToUsdt('1.500000'), { usd: priced }));
  assert.equal(plan.possible, false);
  assert.match((plan as { reason: string }).reason, /the swap on Vaulta pays 76\.9% under the exchanges' price: 100\.0000 A for 1\.500000 USDC/);
});

test("a token the exchanges do not price goes unchecked, and a token not the bridge's is not priced by its symbol", async () => {
  assert.equal((await swapPlan(aAsk, ctx(aToUsdt('1.500000')))).possible, true, 'no prices: nothing to check against');
  // USDT of tethertether on Vaulta is not the bridge's USDT, whatever its symbol: a swap out of it is not priced as a dollar.
  const tether = quoter({
    'vaulta usdt-tethertether usdc-wrap.alcor': swapOf('1.500000', 6, [2], [
      { tokenContract: 'tethertether', to: 'swap.alcor', quantity: '100.000000 USDT', memo: 'swapexactin#2#<account>#1.500000 USDC@wrap.alcor#0' },
    ]),
    'telos usdc-wrap.alcor usdt-wrap.alcor': (amount: string) => swapOf(amount, 6, [118]),
  });
  const plan = await swapPlan(ask({ from: 'vaulta:USDT@tethertether', to: 'bsc:USDT', amount: '100', sender: 'alice' }), ctx(tether, { usd: priced }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
});

test('no exchange price now: the way is refused, not planned unchecked', async () => {
  const plan = await swapPlan(aAsk, ctx(aToUsdt('6.420000'), {
    usd: async (symbol) => { if (symbol === 'A') throw new NoPrice('A: 1 exchanges answered, a price needs 2'); return exchanges[symbol] ?? null; },
  }));
  assert.equal(plan.possible, false);
  assert.match((plan as { reason: string }).reason, /no exchange price now to check the swap on Vaulta against: A: 1 exchanges answered/);
});

test('a side the exchanges do not list leaves the swap unchecked, though the other has no price now', async () => {
  // Neither dollar listed here: the journey's own ends, A and USDT, are left unchecked as well.
  const plan = await swapPlan(aAsk, ctx(aToUsdt('1.500000'), {
    usd: async (symbol) => { if (symbol === 'A') throw new NoPrice('A: the exchanges disagree'); return symbol === 'USDC' || symbol === 'USDT' ? null : exchanges[symbol] ?? null; },
  }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
});

test("the swap on Telos is checked too: 1233 POL at $2 for 0.155 BNB at $1600 is refused", async () => {
  const plan = await swapPlan(ask(), ctx(pool108, { usd: (symbol) => priced(symbol === 'POL' ? 'POL2' : symbol).then((p) => p ?? 2) }));
  assert.equal(plan.possible, false);
  assert.match((plan as { reason: string }).reason, /the swap on Telos pays 89\.9% under the exchanges' price: 1233\.00000000 POL for 0\.15495725 BNB/);
});

test("route.alcor's swap far over the exchanges' price is refused: arbitrage takes the pool before the order lands", async () => {
  // 2026-12-16: 10 A into TLOS on Telos promised 212 TLOS through an A/USDC pool pushed to 4× the market;
  // an order a second earlier took it, and this one waited out its deadline for 68.
  const tlos = (out: string) => quoter({ 'telos a-wrap.alcor tlos-eosio.token': swapOf(out, 4, [123, 115]) });
  const withTlos: ChainReader = { ...read, precision: async (chain, contract, symbol) => (symbol === 'TLOS' ? 4 : read.precision(chain, contract, symbol)) };
  const usd = (symbol: string) => Promise.resolve(({ A: 0.0538, TLOS: 0.00593 } as Record<string, number>)[symbol] ?? null);
  const go = (out: string) => swapPlan(ask({ from: 'vaulta:A', to: 'telos:TLOS@eosio.token', amount: '10', sender: 'alice', recipient: 'bob' }),
    ctx(tlos(out), { usd, read: withTlos }));
  const over = await go('213.4060');
  assert.equal(over.possible, false);
  assert.match((over as { reason: string }).reason, /the swap on Telos pays 135\.2% over the exchanges' price, 10\.0000 A for 213\.4060 TLOS: a pool on the way is off the market/);
  const under = await go('67.8192');
  assert.equal(under.possible, false);
  assert.match((under as { reason: string }).reason, /the swap on Telos pays 25\.2% under the exchanges' price/);
  assert.equal((await go('88.0000')).possible, true, 'within the tolerance it goes');
});

test("the user's own swap at the source over the exchanges' price goes: it is atomic, what it gets over is theirs", async () => {
  const plan = await swapPlan(aAsk, ctx(aToUsdt('9.000000'), { usd: priced }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
});

test('BSC USDT to XPR: a thin Telos pool under the price is passed over, the swap on XPR Network goes', async () => {
  const quote = quoter({
    'telos usdt-wrap.alcor xpr-wrap.alcor': swapOf('50000.0000', 4, [120]),
    'xpr usdt-wrap.alcor xpr-eosio.token': swapOf('60035.0000', 4, [11]),
  });
  const go = (q: Quoter) => swapPlan(ask({ from: 'bsc:USDT', to: 'xpr:XPR', amount: '100', recipient: 'bob' }),
    ctx(q, { usd: priced, routes: [...routes, hop('USDT', 6, 'bsc', 'xpr', '1000000')] }));
  const plan = await go(quote);
  assert.equal(plan.possible, true, JSON.stringify(plan));
  if (!plan.possible) return;
  assert.equal(plan.swaps.length, 1);
  assert.equal(plan.swaps[0].chain, 'xpr');
  const onlyTelos = await go(quoter({ 'telos usdt-wrap.alcor xpr-wrap.alcor': swapOf('50000.0000', 4, [120]) }));
  assert.equal(onlyTelos.possible, false);
  assert.match((onlyTelos as { reason: string }).reason, /the swap on Telos pays 17\.5% under the exchanges' price/);
});

test("the swap at the destination is quoted as route.alcor there swaps, not by every venue Alcor's router knows", async () => {
  // Alcor's router would pay more through a venue route.alcor on XPR does not list (an old book): the plan is not to promise that.
  const quote = quoter({ 'xpr usdt-wrap.alcor xpr-eosio.token': swapOf('70000.0000', 4, [1]) });
  const asked: string[] = [];
  const routeQuote: RouteQuoter = async (chain, input, output) => {
    asked.push(`${chain} ${input.symbol}@${input.contract} ${output.symbol}@${output.contract}`);
    return chain === 'xpr' ? swapOf('60035.0000', 4, [11]) : null;
  };
  const plan = await swapPlan(ask({ from: 'bsc:USDT', to: 'xpr:XPR', amount: '100', recipient: 'bob' }),
    ctx(quote, { routeQuote, routes: [...routes, hop('USDT', 6, 'bsc', 'xpr', '1000000')] }));
  assert.equal(plan.possible, true, JSON.stringify(plan));
  if (!plan.possible) return;
  assert.equal(plan.to.expected, '60035');
  assert.ok(asked.includes('xpr USDT@wrap.alcor XPR@eosio.token'), asked.join('; '));
});

test('no way works: the reason that says most, not the first way\'s', async () => {
  const routesHop = [...routes, hop('USDT', 6, 'bsc', 'xpr', '1000000')];
  const go = (q: Quoter) => swapPlan(ask({ from: 'bsc:USDT', to: 'xpr:XPR', amount: '100', recipient: 'bob' }),
    ctx(q, { usd: priced, routes: routesHop }));
  // No pool on XPR, and Telos pays too far under the exchanges: the price, not the missing pool.
  const thin = await go(quoter({ 'telos usdt-wrap.alcor xpr-wrap.alcor': swapOf('50000.0000', 4, [120]) }));
  assert.match((thin as { reason: string }).reason, /the swap on Telos pays 17\.5% under/);
  // No pool on XPR, and Alcor's router down on Telos: the router's failure, not the missing pool.
  const down: Quoter = async (chain) => { if (chain === 'telos') throw new Error('getRoute: 502'); return null; };
  await assert.rejects(go(down), /502/);
  // No pool anywhere: that, then.
  const none = await go(quoter({}));
  assert.match((none as { reason: string }).reason, /no pool path/);
});

/**
 * 2026-12-19: 1000 USDC on XPR to USDT on BSC. The Telos pool held 535 USDT, so the way through USDC paid 46%
 * under the exchanges and was refused; the way through EASY, which the exchanges do not price, went unchecked
 * and came back possible for 13.6 USDT. The journey is checked end to end, and the answer is the most that goes.
 */
const thinUsdt = (calls: string[] = []) => {
  const fixed = (units: number) => (Math.floor(units * 1e6) / 1e6).toFixed(6);
  return quoter({
    // 535 USDT at the price, then the pool is dry: each USDC over it buys a thousandth.
    'telos usdc-wrap.alcor usdt-wrap.alcor': (amount: string) => {
      calls.push(amount);
      const a = Number(amount);
      return swapOf(fixed(a <= 535 ? a * 0.999 : 534.465 + (a - 535) * 0.001), 6, [118]);
    },
    'xpr usdc-wrap.alcor easy-mon3y': (amount: string) => {
      const easy = fixed(Number(amount) * 62);
      return swapOf(easy, 6, [4512], [
        { tokenContract: 'wrap.alcor', to: 'swap.alcor', quantity: `${Number(amount).toFixed(6)} USDC`, memo: `swapexactin#4512#<account>#${easy} EASY@mon3y#0` },
      ]);
    },
    'telos easy-wrap.alcor usdt-wrap.alcor': swapOf('13.600000', 6, [131, 126, 115, 118]),
  });
};
const easyRoutes = [...routes, ...both('EASY', 6, 'xpr', '1000000', 'mon3y')];
const xprUsdc = (amount: string) => ask({ from: 'xpr:USDC', to: 'bsc:USDT', amount, sender: 'alice' });

test('XPR USDC to BSC USDT over the Telos pool: not 13.6 USDT through an unpriced token, the most that goes instead', async () => {
  const plan = await swapPlan(xprUsdc('1000'), ctx(thinUsdt(), { usd: priced, routes: easyRoutes }));
  assert.equal(plan.possible, false, JSON.stringify(plan));
  const reason = (plan as { reason: string }).reason;
  const most = /^at most ([\d.]+) USDC goes now: (.+)$/.exec(reason);
  assert.ok(most, reason);
  // 563 is where 0.95 of the price runs out; the search lands within 3% under it, three significant digits.
  assert.ok(Number(most[1]) >= 546 && Number(most[1]) <= 563, most[1]);
  assert.match(most[2], /under the exchanges' price/);
  const there = await swapPlan(xprUsdc(most[1]), ctx(thinUsdt(), { usd: priced, routes: easyRoutes }));
  assert.equal(there.possible, true, JSON.stringify(there));
  if (there.possible) assert.equal(there.carried.symbol, 'USDC');
});

test('the journey end to end: a way through a token the exchanges do not price is refused for what it delivers', async () => {
  // No USDC/USDT pool on Telos: EASY is the only way, and 100 USDC for 13.6 USDT is 86% under.
  const quote = thinUsdt();
  const easyOnly: Quoter = (chain, input, output, ...rest) =>
    (input === 'usdc-wrap.alcor' && output === 'usdt-wrap.alcor' ? Promise.resolve(null) : quote(chain, input, output, ...rest));
  const plan = await swapPlan(xprUsdc('100'), ctx(easyOnly, { usd: priced, routes: easyRoutes }));
  assert.equal(plan.possible, false, JSON.stringify(plan));
  assert.match((plan as { reason: string }).reason, /100\.000000 USDC for 13\.600000 USDT pays 86\.4% under the exchanges' price/);
});

test('the most that goes is found once a minute for a pair, not on every refusal', async () => {
  const most: NonNullable<PlanContext['most']> = new Map();
  const first: string[] = [];
  await swapPlan(xprUsdc('1000'), ctx(thinUsdt(first), { usd: priced, routes: easyRoutes, most }));
  const again: string[] = [];
  const plan = await swapPlan(xprUsdc('900'), ctx(thinUsdt(again), { usd: priced, routes: easyRoutes, most }));
  assert.match((plan as { reason: string }).reason, /^at most [\d.]+ USDC goes now/);
  assert.ok(first.length > 10, `${first.length} quotes searching`);
  assert.deepEqual(again, ['900'], 'the second asks only for its own amount');
  const later = await swapPlan(xprUsdc('900'), ctx(thinUsdt(again), { usd: priced, routes: easyRoutes, most, now: NOW + 61 }));
  assert.equal(later.possible, false);
  assert.ok(again.length > 2, 'a minute on, it is searched again');
});
