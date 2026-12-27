/**
 * Dollar prices from centralized exchanges: the median of their book mids
 * against USDT. A mid, not a last trade: one stray trade on a thin pair sits
 * off the book until the next. Never from an Alcor pool: whoever moves that
 * pool would move the price with it.
 *
 * The executor sets a market order's least from it (services/executor), the
 * courier a swapping address's floor, and `/v1/swap/plan` refuses a swap
 * that pays too far under it.
 *
 * Only listed tokens are priced, each by its ticker on the exchanges (`WAX`
 * trades as `WAXP`): a symbol is no proof of the asset, and one that only
 * shares its name with a listing elsewhere would be priced as that. The
 * bridge's dollar tokens are a dollar. A price is the median of the largest
 * group of answers within `spread` of each other (default 0.01, 1%), and that
 * group has to be more than half the answers and at least `minSources` of
 * them (default 2). One exchange alone, or answers with no majority agreeing,
 * is no price (`NoPrice`). One exchange off the others — a thin pair pushed
 * there, a book left behind — is outvoted, not followed and not a block:
 * moving the price takes most of them. Six exchanges are asked, so a token
 * listed on only some of them (XPR: KuCoin, Gate and MEXC) is priced too.
 */
import { fetchJson } from '../net/fetchJson.ts';

/** The bridge's tokens that are a dollar. */
const DOLLARS = new Set(['USDC', 'USDT']);

/** The tokens priced, and their tickers on the exchanges. */
const DEFAULT_TICKERS: Record<string, string> = {
  ETH: 'ETH', BNB: 'BNB', POL: 'POL', WAX: 'WAXP', SUI: 'SUI', NEAR: 'NEAR', A: 'A', XPR: 'XPR',
  // TON's coin, GRAM on Telos: it trades as GRAM since the rename (TONUSDT is gone or stale).
  GRAM: 'GRAM',
  // Every bridged token the exchanges trade belongs here: one left out is no price, and `/v1/swap/plan`
  // checks no swap with it on a side. SOL and TRX were missing until 2026-12-15, and a plan selling
  // 767,120 WAX through SOL for 77 USDT ($2.3k for $77) came back possible.
  SOL: 'SOL', TRX: 'TRX',
  // Telos' own coin, no bridge token: `/v1/swap/plan` checks a swap into or out of TLOS@eosio.token
  // on Telos by it (KuCoin, Gate and MEXC list it).
  TLOS: 'TLOS',
};

/** How long one read of a ticker is used. */
const FRESH_MS = 10_000;

/** The exchanges make no price now: too few answered, or they disagree. */
export class NoPrice extends Error {}

type Source = { name: string; read: (ticker: string) => Promise<number> };

/** The middle of a book's best bid and ask; NaN for a book that is empty or crossed. */
export function mid(bid: unknown, ask: unknown): number {
  const b = Number(bid);
  const a = Number(ask);
  return b > 0 && a >= b ? (b + a) / 2 : NaN;
}

const SOURCES: Source[] = [
  {
    name: 'binance',
    read: async (t) => {
      const book = await fetchJson(`https://api.binance.com/api/v3/ticker/bookTicker?symbol=${t}USDT`);
      return mid(book.bidPrice, book.askPrice);
    },
  },
  {
    name: 'okx',
    read: async (t) => {
      const book = (await fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${t}-USDT`)).data?.[0];
      return mid(book?.bidPx, book?.askPx);
    },
  },
  {
    name: 'bybit',
    read: async (t) => {
      const book = (await fetchJson(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${t}USDT`)).result?.list?.[0];
      return mid(book?.bid1Price, book?.ask1Price);
    },
  },
  {
    name: 'kucoin',
    read: async (t) => {
      const book = (await fetchJson(`https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${t}-USDT`)).data;
      return mid(book?.bestBid, book?.bestAsk);
    },
  },
  {
    name: 'gate',
    read: async (t) => {
      const book = (await fetchJson(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${t}_USDT`))?.[0];
      return mid(book?.highest_bid, book?.lowest_ask);
    },
  },
  {
    name: 'mexc',
    read: async (t) => {
      const book = await fetchJson(`https://api.mexc.com/api/v3/ticker/bookTicker?symbol=${t}USDT`);
      return mid(book.bidPrice, book.askPrice);
    },
  },
];

/** The middle of `values`; the mean of the two middle ones for an even count. */
export function median(values: number[]): number {
  if (!values.length) throw new Error('no values to take a median of');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The tickers priced: `SYMBOL:TICKER,…` listed over the defaults. */
export function tickers(listed = ''): Record<string, string> {
  const out = { ...DEFAULT_TICKERS };
  for (const pair of listed.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [symbol, ticker] = pair.split(':');
    if (!symbol || !ticker) throw new Error(`tickers: ${pair} is not SYMBOL:TICKER`);
    out[symbol] = ticker;
  }
  return out;
}

/**
 * The price the exchanges' answers make, or why they make none: too few, or
 * no majority of them within `spread` of each other. The median of the
 * largest such group; a group of more than half the answers holds the middle
 * one, so there is only one.
 */
export function agreed(ticker: string, prices: number[], minSources: number, spread: number): number {
  if (prices.length < minSources) throw new NoPrice(`${ticker}: ${prices.length} exchanges answered, a price needs ${minSources}`);
  const sorted = [...prices].sort((a, b) => a - b);
  let group: number[] = [];
  for (let i = 0, j = 0; j < sorted.length; j++) {
    while (sorted[j] > sorted[i] * (1 + spread)) i++;
    if (j - i + 1 > group.length) group = sorted.slice(i, j + 1);
  }
  if (group.length * 2 <= sorted.length || group.length < minSources) {
    throw new NoPrice(`${ticker}: the exchanges disagree, ${sorted.join(', ')}`);
  }
  return median(group);
}

export type CexOptions = {
  /** What is priced, and by which ticker: `tickers()` by default. */
  tickers?: Record<string, string>;
  /** Answers a price needs (default 2). */
  minSources?: number;
  /** How far apart the answers may be, as a fraction of the lowest (default 0.01). */
  spread?: number;
};

export class CexPrices {
  private readonly tickers: Record<string, string>;
  private readonly minSources: number;
  private readonly spread: number;
  private cache = new Map<string, { at: number; usd: Promise<number> }>();

  constructor(o: CexOptions = {}) {
    this.tickers = o.tickers ?? tickers();
    this.minSources = o.minSources ?? 2;
    this.spread = o.spread ?? 0.01;
  }

  /** Whether `symbol` is priced at all: a dollar token, or one listed. */
  lists(symbol: string): boolean {
    return DOLLARS.has(symbol) || symbol in this.tickers;
  }

  /** Dollars per `symbol`; throws `NoPrice` when the exchanges make none. */
  usd(symbol: string): Promise<number> {
    if (DOLLARS.has(symbol)) return Promise.resolve(1);
    const ticker = this.tickers[symbol];
    if (!ticker) return Promise.reject(new Error(`${symbol} is not a listed token: no price`));
    const hit = this.cache.get(symbol);
    if (hit && Date.now() - hit.at < FRESH_MS) return hit.usd;
    const usd = this.read(ticker);
    usd.catch(() => this.cache.delete(symbol));
    this.cache.set(symbol, { at: Date.now(), usd });
    return usd;
  }

  private async read(ticker: string): Promise<number> {
    const answers = await Promise.allSettled(SOURCES.map((s) => s.read(ticker)));
    const prices = answers.flatMap((a) => (a.status === 'fulfilled' && Number.isFinite(a.value) && a.value > 0 ? [a.value] : []));
    return agreed(ticker, prices, this.minSources, this.spread);
  }
}
