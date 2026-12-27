/**
 * The best swap bridgeroute can make of an order: what the executor sends, and
 * what `/v1/swap/plan` promises, from the same reckoning — one question to
 * Alcor's router.
 *
 * bridgeroute sends an order's token to listed venues, every leg in that token,
 * and measures what comes back. So a step is one or more legs of one token into
 * another; a swap is one step, or two through a token between them (`execvia`):
 * all the legs in the order's token first, then what they bought of the token
 * between shared out along the legs in it.
 *
 * Where bridgeroute has `execvia`, the router is asked for that shape
 * (`through`, alcor_router docs/bridge-plan.md): no loop on the output, and
 * every leg that hands a token from one venue to the next hands the same one,
 * of the `through` contract. It weighs pools and orderbooks, one after another
 * and side by side, itself. Elsewhere its answer is taken only in one step.
 */
import { decimalAmount, decimalUnits } from '../units.ts';

export type { SwapToken } from '../chains/swaps.ts';
import type { SwapToken } from '../chains/swaps.ts';
/** One transfer to a venue, its memo naming the receiver `<account>` where the router writes one. */
export type Transfer = { to: string; quantity: string; memo: string };

export type Step = {
  input: SwapToken;
  output: SwapToken;
  amount: bigint;
  /** What the step should buy, units of `output`. */
  out: bigint;
  /** What it should hand back of `input`. */
  change: bigint;
  transfers: Transfer[];
  /** Percent: what the step pays under its best price. */
  priceImpact: number;
  pools: number[];
  markets: number[];
};

export type SwapQuote = {
  /** What the swap should buy, units of the token bought. */
  out: bigint;
  /** The token between two steps, or null for one. */
  via: SwapToken | null;
  steps: Step[];
  /** Percent, both steps together. */
  priceImpact: number;
};

/** Alcor's router as read here: its legs, each with the contract of the token it sends. */
export type RouterRoute = {
  out: bigint;
  transfers: (Transfer & { tokenContract: string })[];
  priceImpact: number;
  pools: number[];
  markets: number[];
};
/** What a route may be: two steps through a token of `through` (null: one step), orderbooks or not. */
export type RouterShape = { through: string | null; book: boolean };
/** Each leg's own least `slippageBps` under what it should pay. */
export type Router = (input: SwapToken, output: SwapToken, amount: bigint, slippageBps: bigint, shape: RouterShape) => Promise<RouterRoute | null>;

export type QuoteOptions = {
  router: Router;
  /** The accounts bridgeroute lists as venues, by kind: 1 an AMM, 2 and 3 orderbooks. */
  venues: Map<string, number>;
  /**
   * The contract whose tokens may stand between two steps (`execvia`). Null
   * where bridgeroute has no `execvia`.
   */
  through: string | null;
  /** What each leg asks at least, in basis points under what it should pay. */
  slippageBps: bigint;
  /** No orderbook legs at all: after one left more change than bridgeroute takes. */
  noBook?: boolean;
};

const AMM = 1;
const same = (a: SwapToken, b: SwapToken) => a.contract === b.contract && a.symbol === b.symbol;
/** A decimal cut to `precision` places, as the router may write more of them than the token has. */
const roundedDown = (text: string, precision: number): string => {
  const [whole, fraction = ''] = text.split('.');
  return precision && fraction ? `${whole}.${fraction.slice(0, precision)}` : whole;
};

/**
 * The best swap of `amount` of `input` into `output`, in one step or two; null
 * when there is none. Where bridgeroute lists no orderbook the router is asked
 * for none. Where it lists one but the router's best goes through the book in a
 * way bridgeroute cannot send, the best without the book is taken. On XPR on
 * 2026-11-23 an order waited eight minutes on "no route", and was cancelled,
 * while the pools alone paid above its least.
 */
export async function bestSwap(input: SwapToken, output: SwapToken, amount: bigint, o: QuoteOptions): Promise<SwapQuote | null> {
  if (amount <= 0n) return null;
  const book = !o.noBook && [...o.venues.values()].some((kind) => kind !== AMM);
  const best = await routed(input, output, amount, { ...o, noBook: !book });
  if (best || !book) return best;
  return routed(input, output, amount, { ...o, noBook: true });
}

/** The router's answer to one shape of question, as bridgeroute can send it; null when it cannot. */
async function routed(input: SwapToken, output: SwapToken, amount: bigint, o: QuoteOptions): Promise<SwapQuote | null> {
  const r = await o.router(input, output, amount, o.slippageBps, { through: o.through, book: !o.noBook });
  if (!r || r.out <= 0n) return null;
  const step = oneStep(input, output, amount, r, o);
  if (step) return { out: step.out, via: null, steps: [step], priceImpact: step.priceImpact };
  return twoSteps(input, output, amount, r, o);
}

/** A leg to a listed venue, an AMM only without the book; null for any other. */
function venueOf(t: { to: string }, o: QuoteOptions): number | null {
  const kind = o.venues.get(t.to);
  return kind === undefined || (o.noBook && kind !== AMM) ? null : kind;
}

/** The router's route as one step: every leg in `a` at exactly its places, to a listed venue, all of `amount`. */
function oneStep(a: SwapToken, b: SwapToken, amount: bigint, r: RouterRoute, o: QuoteOptions): Step | null {
  if (!r.transfers.length) return null;
  let spent = 0n;
  for (const t of r.transfers) {
    const [text, symbol] = t.quantity.split(' ');
    if (t.tokenContract !== a.contract || symbol !== a.symbol || !/^\d+(\.\d+)?$/.test(text)) return null;
    if ((text.split('.')[1]?.length ?? 0) !== a.precision) return null;
    if (venueOf(t, o) === null) return null;
    spent += decimalUnits(text, a.precision);
  }
  if (spent !== amount) return null;
  return {
    input: a, output: b, amount, out: r.out, change: 0n,
    transfers: r.transfers.map(({ to, quantity, memo }) => ({ to, quantity, memo })),
    priceImpact: r.priceImpact, pools: r.pools, markets: r.markets,
  };
}

/**
 * The router's route as two steps through one token X of `through`: legs in
 * `a`, some buying `b` and some X, then legs in X buying `b` — USDC into ETH on
 * the book, ETH into POL in a pool. The amounts the router gave the legs in X
 * are only their shares of what was bought of it. Null for any other route.
 */
function twoSteps(a: SwapToken, b: SwapToken, amount: bigint, r: RouterRoute, o: QuoteOptions): SwapQuote | null {
  if (!o.through) return null;
  const first: Transfer[] = [];
  const then: Transfer[] = [];
  let via: SwapToken | null = null;
  let spent = 0n;
  let shared = 0n;
  for (const t of r.transfers) {
    const [text, symbol] = t.quantity.split(' ');
    if (!/^\d+(\.\d+)?$/.test(text)) return null;
    const places = text.split('.')[1]?.length ?? 0;
    if (venueOf(t, o) === null) return null;
    const leg = { to: t.to, quantity: t.quantity, memo: t.memo };
    if (t.tokenContract === a.contract && symbol === a.symbol) {
      if (places !== a.precision) return null;
      spent += decimalUnits(text, a.precision);
      first.push(leg);
      continue;
    }
    const x: SwapToken = { contract: t.tokenContract, symbol, precision: places };
    if (x.contract !== o.through || same(x, b) || (via && !(same(via, x) && via.precision === x.precision))) return null;
    via = x;
    shared += decimalUnits(text, x.precision);
    then.push(leg);
  }
  if (!via || !first.length || !then.length || spent !== amount) return null;
  const step = (input: SwapToken, output: SwapToken, units: bigint, out: bigint, transfers: Transfer[]): Step => ({
    input, output, amount: units, out, change: 0n, transfers, priceImpact: r.priceImpact, pools: r.pools, markets: r.markets,
  });
  return { out: r.out, via, steps: [step(a, via, amount, shared, first), step(via, b, shared, r.out, then)], priceImpact: r.priceImpact };
}

/** Alcor's router at `api` (`/api/v3/swapRouter/getRoute`), exactIn, its legs paying `receiver`. */
export function alcorRouter(api: string, receiver: string, fetchJson: (url: string) => Promise<any>, maxHops = '3'): Router {
  return async (input, output, amount, slippageBps, shape) => {
    const q = new URLSearchParams({
      tradeType: 'exactIn',
      input: `${input.symbol.toLowerCase()}-${input.contract}`,
      output: `${output.symbol.toLowerCase()}-${output.contract}`,
      amount: decimalAmount(amount, input.precision),
      slippage: String(Number(slippageBps) / 100),
      receiver,
      maxHops,
    });
    if (shape.through) q.set('through', shape.through);
    if (!shape.book) q.set('orderbook', 'false');
    let answer: any;
    try {
      answer = await fetchJson(`${api}/api/v3/swapRouter/getRoute?${q}`);
    } catch (err) {
      // `Unknown token` for a token no pool holds, `No route`: no route, not a failure.
      const status = (err as { status?: number }).status;
      if (status === 400 || status === 404) return null;
      throw err;
    }
    if (answer?.error || !answer?.routes?.length || !answer?.output?.amount) return null;
    const hops = (answer.routes as { hops?: { pool?: number; market?: number }[] }[]).flatMap((x) => x.hops ?? []);
    return {
      out: decimalUnits(roundedDown(String(answer.output.amount), output.precision), output.precision),
      transfers: (answer.transfers ?? []).map((t: any) => ({ to: t.to, quantity: t.quantity, memo: t.memo, tokenContract: t.tokenContract })),
      priceImpact: Number(answer.priceImpact ?? 0),
      pools: hops.filter((h) => h.pool !== undefined).map((h) => Number(h.pool)),
      markets: hops.filter((h) => h.market !== undefined).map((h) => Number(h.market)),
    };
  };
}
