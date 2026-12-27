/** `/v1/liquidity`: where Alcor's pools and order book are too thin for what the bridge brings (liquidity.ts). */

import { ANTELOPE_SWAPS, type SwapToken } from '../../../src/chains/swaps.ts';
import { CexPrices } from '../../../src/swap/prices.ts';
import { routeSwap, type RouteSwap } from '../../../src/swap/route.ts';
import { parseAsset } from '../../../src/units.ts';
import { SETTLEMENT_CHAIN } from '../config.ts';
import { assetFor } from '../fast.ts';
import { DAY } from '../activity.ts';
import { FLOW_DAYS, liquidityReport, type Flow, type LiquidityReport, type Market, type Waited } from '../liquidity.ts';
import type { VolumeRow } from '../db.ts';
import { memo } from '../memo.ts';
import { routes, status } from './cache.ts';
import { chainOf, type Deps } from './deps.ts';
import { exact, json, type Route } from './http.ts';

export const liquidityRoutes: Route[] = [
  {
    shown: '/v1/liquidity',
    match: exact('/v1/liquidity'),
    handle: async ({ deps }) => json(200, await liquiditySoon(deps), 300),
  },
];

/**
 * A few hundred router quotes a report: made every ten minutes, and while the
 * next one is made the last is answered, up to an hour old.
 */
let reportMemo: (() => Promise<LiquidityReport>) | undefined;
export function liquiditySoon(deps: Deps): Promise<LiquidityReport> {
  // A report with sizes not measured is kept for a minute only: the next one tries them again.
  reportMemo ??= memo((r) => (r.unread ? 60_000 : 10 * 60_000), () => report(deps), { staleMs: 60 * 60_000 });
  return reportMemo();
}

/** The exchanges' prices, the same list `/v1/swap/plan` checks swaps against. */
const exchanges = new CexPrices();

const swaps = new Map<string, RouteSwap>();
function swapOn(chain: string): RouteSwap {
  let swap = swaps.get(chain);
  if (!swap) swaps.set(chain, (swap = routeSwap(chain)));
  return swap;
}

async function report(deps: Deps): Promise<LiquidityReport> {
  const now = Math.floor(Date.now() / 1000);
  const since = now - FLOW_DAYS * DAY;
  const [current, all] = await Promise.all([status(deps), routes(deps)]);
  return liquidityReport({
    markets: markets(current.sources as AntelopeSource[], all as { symbol: string; precision: number; from: string; via: string | null }[]),
    flows: flows(deps, deps.store.volume(since, false)),
    telosFlows: flows(deps, deps.store.volumeOnTelos(since)),
    waited: waited(deps, since),
    usd: (symbol) => (exchanges.lists(symbol) ? exchanges.usd(symbol) : Promise.resolve(null)),
    swap: (chain, input, output, amount) => swapOn(chain)(input, output, amount, 50n),
    now,
  });
}

type AntelopeSource = { id: string; kind?: string; routes?: { antelopeToken?: SwapToken | null }[] };

/**
 * Every bridged token on every chain where route.alcor swaps: on Telos the
 * mirrors (`wrap.alcor`) of every asset that leaves it, elsewhere the tokens
 * the chain's routes pay out.
 */
function markets(sources: AntelopeSource[], all: { symbol: string; precision: number; from: string; via: string | null }[]): Market[] {
  const out: Market[] = [];
  const seen = new Set<string>();
  const add = (chain: string, token: SwapToken) => {
    const key = `${chain}|${token.contract}|${token.symbol}`;
    if (!ANTELOPE_SWAPS[chain]?.route || seen.has(key)) return;
    seen.add(key);
    out.push({ chain, token });
  };
  for (const r of all) {
    if (r.from === SETTLEMENT_CHAIN && r.via === null) add(SETTLEMENT_CHAIN, { contract: 'wrap.alcor', symbol: r.symbol, precision: r.precision });
  }
  for (const s of sources) {
    for (const r of s.routes ?? []) if (r.antelopeToken) add(s.id, r.antelopeToken);
  }
  return out;
}

/** Crossings, in whole tokens, by the far chain. */
function flows(deps: Deps, rows: VolumeRow[]): Flow[] {
  return rows.flatMap((r) => {
    const chain = chainOf(deps, r.domain);
    const asset = assetFor(r.token, r.domain);
    if (!chain || !asset) return [];
    return [{ chain, symbol: asset.symbol, direction: r.direction, amount: Number(BigInt(r.amount ?? 0)) / 10 ** asset.precision, count: r.count }];
  });
}

/** Orders that gave up since `since`, once under the token sold and once under the token wanted. */
function waited(deps: Deps, since: number): Waited[] {
  const counts = new Map<string, Waited>();
  for (const row of deps.store.swapsGivenUp(since)) {
    for (const written of [row.input, row.least!]) {
      const symbol = parseAsset(written.split('@')[0]).symbol;
      const key = `${row.chain}|${symbol}`;
      const w = counts.get(key) ?? { chain: row.chain, symbol, count: 0 };
      w.count++;
      counts.set(key, w);
    }
  }
  return [...counts.values()];
}
