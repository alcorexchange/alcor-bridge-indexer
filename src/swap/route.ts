/**
 * bridgeroute's best swap on a chain, its venues as chains/swaps.ts lists
 * them: what `/v1/swap/plan` promises on Telos, and what a swapping deposit
 * address estimates (the courier). The executor makes the same swap
 * (quote.ts `bestSwap`), with the venues it reads from the contract.
 */
import { ANTELOPE_SWAPS, VENUE_KIND, type SwapToken } from '../chains/swaps.ts';
import { fetchJson } from '../net/fetchJson.ts';
import { alcorRouter, bestSwap, type SwapQuote } from './quote.ts';

export type RouteSwap = (input: SwapToken, output: SwapToken, amount: bigint, slippageBps: bigint) => Promise<SwapQuote | null>;

export function routeSwap(chain: string): RouteSwap {
  const swaps = ANTELOPE_SWAPS[chain];
  if (!swaps?.route) throw new Error(`bridgeroute is not deployed on ${chain} (src/chains/swaps.ts)`);
  const venues = new Map(swaps.venues.map((v) => [v.account, VENUE_KIND[v.kind]] as [string, number]));
  const router = alcorRouter(swaps.alcorApi, swaps.route, fetchJson);
  const through = swaps.through ?? null;
  return (input, output, amount, slippageBps) => bestSwap(input, output, amount, { router, venues, through, slippageBps });
}
