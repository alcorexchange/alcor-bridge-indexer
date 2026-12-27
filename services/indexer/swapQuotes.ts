/**
 * What an open order's best swap pays now: the price an order waits for.
 *
 * An order that arrived is swapped by the executor within seconds, unless no
 * route pays its least; then it waits for one until its deadline and goes back
 * as it arrived. Its page said only "Swapping" all that while. Read here — the
 * same quote the executor makes (swap/route.ts, quote.ts `bestSwap`) — each such
 * order carries what it would get now (`best`), so the page can say what it
 * waits for: "pools pay 3.374 USDC, the order needs at least 3.3825".
 *
 * Kept in memory, replaced each read, as the courier's holds are
 * (deliveries.ts): it is the market's state, not the bridge's. A quote older
 * than `STALE_MS` is not shown. A market order (a least of zero, set by the
 * executor from the exchanges' price) is not quoted: its own least is not
 * known here.
 */
import { parseAsset, assetText } from '../../src/units.ts';
import { routeSwap, type RouteSwap } from '../../src/swap/route.ts';
import type { Store, SwapRow } from './db.ts';

export type SwapBest = {
  /** What the best swap pays now, as a chain writes it: `3.374413 USDC`. */
  out: string;
  /** Unix seconds it was read. */
  at: number;
};

const STALE_MS = 60_000;
/** The executor's own leg slippage; the quote's `out` does not depend on it. */
const SLIPPAGE_BPS = 50n;

let best = new Map<string, SwapBest>();
const quoters = new Map<string, RouteSwap>();

const keyOf = (chain: string, id: number): string => `${chain}:${id}`;

/** `0.00197202 ETH@wrap.alcor` as the quote takes it. */
function token(written: string) {
  const [quantity, contract] = written.split('@');
  const a = parseAsset(quantity);
  return { quantity: a, token: { contract, symbol: a.symbol, precision: a.precision } };
}

/** Quote every open order once; how many were quoted. A failed quote leaves that order without one. */
export async function followSwapQuotes(store: Store, now = Date.now()): Promise<number> {
  const open = store.openSwaps(Math.floor(now / 1000)).filter((row) => parseAsset(row.least!.split('@')[0]).units > 0n);
  const next = new Map<string, SwapBest>();
  for (const row of open) {
    const quoted = await quote(row).catch((err: Error) => {
      console.log(`[swap-quotes] ${row.chain} order ${row.id}: ${err.message}`);
      return null;
    });
    if (quoted) next.set(keyOf(row.chain, row.id), { out: quoted, at: Math.floor(now / 1000) });
  }
  best = next;
  return next.size;
}

async function quote(row: SwapRow): Promise<string | null> {
  let swap = quoters.get(row.chain);
  if (!swap) quoters.set(row.chain, (swap = routeSwap(row.chain)));
  const input = token(row.input);
  const output = token(row.least!);
  const q = await swap(input.token, output.token, input.quantity.units, SLIPPAGE_BPS);
  return q ? assetText(q.out, output.token.precision, output.token.symbol) : null;
}

/** Remember quotes as read: for tests. */
export function rememberSwapQuotes(list: { chain: string; id: number; best: SwapBest }[]): void {
  best = new Map(list.map((q) => [keyOf(q.chain, q.id), q.best]));
}

/** What `chain`'s order `id` would get now, if it was quoted within `STALE_MS`. */
export function swapBest(chain: string, id: number, now = Date.now()): SwapBest | null {
  const b = best.get(keyOf(chain, id));
  return b && now - b.at * 1000 <= STALE_MS ? b : null;
}
