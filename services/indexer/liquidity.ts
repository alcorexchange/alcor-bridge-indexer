/**
 * Where liquidity is missing: `/v1/liquidity`.
 *
 * The bridge brings tokens to every Antelope chain Alcor trades on, and what
 * arrives is swapped there — on Alcor's pools and order book, through the same
 * router route.alcor executes. Where those are thin, a swap costs percents
 * against the exchanges' price, and the people the bridge brought there go
 * elsewhere. Volume starts with liquidity: this report shows a liquidity
 * provider, a market maker or an agent where adding it meets flow already
 * there.
 *
 * For each bridged token on each such chain, against USDC@wrap.alcor:
 *
 * - **Cost**: the router's real quote to sell and to buy the token for a round
 *   number of dollars, against the exchanges' price. 1% on $1,000 is $10 lost
 *   by whoever swaps; the fee a pool or a maker earns is inside it.
 * - **Flow**: what the bridge carried of that token to and from the chain in
 *   the last `FLOW_DAYS`. On Telos only what started or ended there: every
 *   crossing passes Telos, and a hop carried on to another chain swaps nothing
 *   on the way (two in three deposits in the 30 days to 2026-12-15).
 * - **Waited**: swap orders on the chain that gave up — no route paid their
 *   least before the deadline — selling or buying that token. Demand that was
 *   there and was not met.
 *
 * A token without an exchange price has no cost here: there is nothing to
 * measure a swap against. It is listed, its cost null and why.
 */
import type { SwapQuote, SwapToken } from '../../src/swap/quote.ts';
import type { Direction } from './db.ts';

/** The trade sizes quoted, in dollars. */
export const SIZES_USD = [100, 1_000, 10_000] as const;
/** A gap: a swap of `GAP.sizeUsd` costing more than `GAP.costBps` (or no route), where flow or a waited order was seen. */
export const GAP = { sizeUsd: 1_000, costBps: 100 } as const;
/** The window flow and waited orders are counted over. */
export const FLOW_DAYS = 30;
/** Markets quoted at once: the routers are Alcor's public API, which answers 429 to a burst. */
const QUOTES_AT_ONCE = 2;
/** Waits before asking a router again after a 429, in ms. */
const RETRY_MS = [2_000, 5_000, 10_000];

/** The token every cost is measured against, on every chain: the bridge's USDC. */
export const QUOTE_TOKEN: SwapToken = { contract: 'wrap.alcor', symbol: 'USDC', precision: 6 };

/** Where to start, for whoever adds liquidity. */
export const HOW = {
  pool: 'https://docs.alcor.exchange/alcor-swap/providing-liquidity',
  poolContract: 'https://docs.alcor.exchange/developers-api/amm-swap-contract-api',
  orderBook: 'https://docs.alcor.exchange/developers-api/order-book/market-making',
  openMarket: 'https://docs.alcor.exchange/open-a-spot-market',
} as const;

/** A bridged token on a chain where Alcor swaps it. */
export type Market = { chain: string; token: SwapToken };

/** What the bridge carried of `symbol` to or from `chain` over the window, in whole tokens. */
export type Flow = { chain: string; symbol: string; direction: Direction; amount: number; count: number };

/** Swap orders on `chain` that gave up, by the token sold or wanted. */
export type Waited = { chain: string; symbol: string; count: number };

export type LiquiditySources = {
  markets: Market[];
  /** Crossings by the far chain: a chain's own come and go. */
  flows: Flow[];
  /** Crossings that started or ended on Telos (`Store.volumeOnTelos`), by the far chain they came from or went to. */
  telosFlows: Flow[];
  waited: Waited[];
  /** Dollars per token by the exchanges; null when they make no price. */
  usd: (symbol: string) => Promise<number | null>;
  /** The best swap route.alcor would make on `chain`; null when there is no route. */
  swap: (chain: string, input: SwapToken, output: SwapToken, amount: bigint) => Promise<SwapQuote | null>;
  now: number;
  /** Waits before asking a router again after a 429, in ms: `RETRY_MS` unless a test shortens them. */
  retryMs?: number[];
};

/** One side of one size: what a swap of `usd` dollars costs, and where it went. */
export type Fill = {
  usd: number;
  /** Basis points lost against the exchanges' price; null when there is no route, or it was not measured. */
  costBps: number | null;
  /** The router did not answer: not measured this time, which is not "no route". */
  unread?: true;
  pools: number[];
  markets: number[];
};

export type MarketReport = {
  chain: string;
  token: SwapToken;
  priceUsd: number | null;
  /** Why there is no cost, when there is none. */
  note?: string;
  sell: Fill[];
  buy: Fill[];
  flow: { days: number; inUsd: number | null; outUsd: number | null; crossings: number };
  waited: { days: number; orders: number };
  gap: boolean;
  /**
   * An estimate to rank by: what the window's flow would lose at this depth,
   * at the cost of a `GAP.sizeUsd` swap — what came in sold, what went out
   * bought, each at its own side's cost. Null without a price.
   */
  lostUsd: number | null;
};

export type LiquidityReport = {
  asOf: number;
  quote: SwapToken;
  sizesUsd: readonly number[];
  gapRule: typeof GAP;
  how: typeof HOW;
  /** Quotes the routers did not answer this time: those sizes are not measured. */
  unread: number;
  /** Markets where a gap is, the costliest flow first. */
  gaps: MarketReport[];
  markets: MarketReport[];
};

/** `fn` over `list`, `limit` at a time, results in order. */
async function inTurns<T, R>(list: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}

const units = (tokens: number, precision: number): bigint => BigInt(Math.floor(tokens * 10 ** precision));
const tokens = (amount: bigint, precision: number): number => Number(amount) / 10 ** precision;
const bps = (got: number, fair: number): number => Math.max(0, Math.round((1 - got / fair) * 10_000));

const isDollar = (t: SwapToken) => t.symbol === 'USDT' || t.symbol === 'USDC';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The router's quote, asked again after a 429; `undefined` when it never answered. */
async function quoted(s: LiquiditySources, chain: string, input: SwapToken, output: SwapToken, amount: bigint): Promise<SwapQuote | null | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await s.swap(chain, input, output, amount);
    } catch (err) {
      const message = (err as Error).message;
      const waits = s.retryMs ?? RETRY_MS;
      if (/\b429\b/.test(message) && attempt < waits.length) {
        await sleep(waits[attempt]);
        continue;
      }
      console.log(`[liquidity] ${chain} ${input.symbol}->${output.symbol}: ${message}`);
      return undefined;
    }
  }
}

async function fill(s: LiquiditySources, chain: string, input: SwapToken, output: SwapToken, amount: bigint, usd: number, outUsd: (out: bigint) => number): Promise<Fill> {
  const q = await quoted(s, chain, input, output, amount);
  if (q === undefined) return { usd, costBps: null, unread: true, pools: [], markets: [] };
  if (!q || q.out <= 0n) return { usd, costBps: null, pools: [], markets: [] };
  return {
    usd,
    costBps: bps(outUsd(q.out), usd),
    pools: [...new Set(q.steps.flatMap((st) => st.pools))],
    markets: [...new Set(q.steps.flatMap((st) => st.markets))],
  };
}

async function marketReport(s: LiquiditySources, m: Market): Promise<MarketReport> {
  const price = isDollar(m.token) ? 1 : await s.usd(m.token.symbol).catch(() => null);
  const quote = QUOTE_TOKEN;

  const flows = m.chain === 'telos'
    ? s.telosFlows.filter((f) => f.symbol === m.token.symbol)
    : s.flows.filter((f) => f.symbol === m.token.symbol && f.chain === m.chain);
  const sum = (d: Direction) => flows.filter((f) => f.direction === d).reduce((a, f) => a + f.amount, 0);
  // Into the chain: a deposit from it is the token leaving it, unless it is the hub, where deposits arrive.
  const into = m.chain === 'telos' ? sum('deposit') : sum('withdrawal');
  const out = m.chain === 'telos' ? sum('withdrawal') : sum('deposit');
  const flow = {
    days: FLOW_DAYS,
    inUsd: price === null ? null : Math.round(into * price),
    outUsd: price === null ? null : Math.round(out * price),
    crossings: flows.reduce((a, f) => a + f.count, 0),
  };
  const waited = {
    days: FLOW_DAYS,
    orders: s.waited.filter((w) => w.chain === m.chain && w.symbol === m.token.symbol).reduce((a, w) => a + w.count, 0),
  };

  if (price === null) {
    return { chain: m.chain, token: m.token, priceUsd: null, note: 'no exchange price to measure a swap against', sell: [], buy: [], flow, waited, gap: false, lostUsd: null };
  }

  const sell = await inTurns([...SIZES_USD], 1, (usd) =>
    fill(s, m.chain, m.token, quote, units(usd / price, m.token.precision), usd, (o) => tokens(o, quote.precision)));
  const buy = await inTurns([...SIZES_USD], 1, (usd) =>
    fill(s, m.chain, quote, m.token, units(usd, quote.precision), usd, (o) => tokens(o, m.token.precision) * price));

  const sold = sell.find((f) => f.usd === GAP.sizeUsd)!;
  const bought = buy.find((f) => f.usd === GAP.sizeUsd)!;
  const seen = flow.crossings > 0 || waited.orders > 0;
  if (sold.unread || bought.unread) {
    return { chain: m.chain, token: m.token, priceUsd: price, note: 'a router did not answer: not measured this time', sell, buy, flow, waited, gap: false, lostUsd: null };
  }
  // No route is the whole amount lost.
  const cost = (f: Fill) => (f.costBps ?? 10_000) / 10_000;
  const gap = seen && Math.max(cost(sold), cost(bought)) * 10_000 > GAP.costBps;
  const lostUsd = Math.round((flow.inUsd ?? 0) * cost(sold) + (flow.outUsd ?? 0) * cost(bought));

  return { chain: m.chain, token: m.token, priceUsd: price, sell, buy, flow, waited, gap, lostUsd };
}

export async function liquidityReport(s: LiquiditySources): Promise<LiquidityReport> {
  const markets = await inTurns(s.markets.filter((m) => !(m.token.contract === QUOTE_TOKEN.contract && m.token.symbol === QUOTE_TOKEN.symbol)), QUOTES_AT_ONCE, (m) => marketReport(s, m));
  const gaps = markets.filter((m) => m.gap).sort((a, b) => (b.lostUsd ?? 0) - (a.lostUsd ?? 0) || b.waited.orders - a.waited.orders);
  const unread = markets.reduce((a, m) => a + [...m.sell, ...m.buy].filter((f) => f.unread).length, 0);
  return { asOf: s.now, quote: QUOTE_TOKEN, sizesUsd: SIZES_USD, gapRule: GAP, how: HOW, unread, gaps, markets };
}
