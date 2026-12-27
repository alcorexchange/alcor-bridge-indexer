/** `/v1/swap/quote` and `/v1/swap/plan`: a swap on one chain, and a crossing with swaps in it. */

import { nearRpc } from '../../../src/near/rpc.ts';
import { getTableRows, type RpcEndpoints } from '../../../src/net/antelope.ts';
import { fetchJson } from '../../../src/net/fetchJson.ts';
import { CexPrices } from '../../../src/swap/prices.ts';
import { parseAsset } from '../../../src/units.ts';
import { SETTLEMENT_CHAIN, type IndexerConfig } from '../config.ts';
import { alcorQuote, antelopeBooks, PlanRefused, routeQuoter, swapPlan, type ChainReader, type PlanChain, type PlanContext, type PlanRoute } from '../plan.ts';
import { evmSwapQuote, QuoteRefused } from '../quote.ts';
import { remembered } from '../memo.ts';
import { routes, status } from './cache.ts';
import { exact, fail, json, type Route } from './http.ts';

export const swapRoutes: Route[] = [
  {
    shown: '/v1/swap/quote?chain=&tokenIn=&tokenOut=&amountIn=[&slippageBps=50]',
    match: exact('/v1/swap/quote'),
    handle: async ({ deps, q }) => {
      const chain = q.get('chain') ?? '';
      const source = (await status(deps)).sources.find((x) => x.id === chain) as { routes: { token: string | null }[] } | undefined;
      try {
        const quote = await evmSwapQuote({
          chain,
          tokenIn: q.get('tokenIn') ?? '',
          tokenOut: q.get('tokenOut') ?? '',
          amountIn: q.get('amountIn') ?? '',
          slippageBps: Number(q.get('slippageBps') ?? 50),
        }, (source?.routes ?? []).flatMap((r) => (r.token ? [r.token] : [])));
        return json(200, quote);
      } catch (err) {
        return err instanceof QuoteRefused
          ? fail(400, 'INVALID_REQUEST', err.message)
          : fail(502, 'UPSTREAM_ERROR', (err as Error).message);
      }
    },
  },
  {
    shown: '/v1/swap/plan?from=&to=&amount=&recipient=&sender=[&slippageBps=50][&deadlineSeconds=1800][&courierFee=]',
    match: exact('/v1/swap/plan'),
    handle: async ({ deps, q }) => {
      try {
        const [all, current] = await Promise.all([routes(deps), status(deps)]);
        const plan = await swapPlan({
          from: q.get('from') ?? '',
          to: q.get('to') ?? '',
          amount: q.get('amount') ?? '',
          recipient: q.get('recipient') ?? '',
          sender: q.get('sender') ?? '',
          slippageBps: Number(q.get('slippageBps') ?? 50),
          deadlineSeconds: Number(q.get('deadlineSeconds') ?? 1800),
          courierFee: q.get('courierFee') ?? undefined,
        }, {
          routes: all as PlanRoute[],
          chains: current.sources as PlanChain[],
          settlement: { bridge: deps.cfg.savanna.accounts.bridge, hop: deps.cfg.savanna.accounts.hop ?? null },
          quote: alcorQuote,
          routeQuote: swapsFor(deps.cfg).quote,
          books: swapsFor(deps.cfg).books,
          read: readerFor(deps.cfg),
          usd: (symbol) => (exchanges.lists(symbol) ? exchanges.usd(symbol) : Promise.resolve(null)),
          now: Math.floor(Date.now() / 1000),
          most,
        });
        return json(200, plan);
      } catch (err) {
        return err instanceof PlanRefused
          ? fail(400, 'INVALID_REQUEST', err.message)
          : fail(502, 'UPSTREAM_ERROR', (err as Error).message);
      }
    },
  },
];

/** The most that goes of each pair the pools refused at a larger amount, one for the process (PlanContext.most). */
const most: NonNullable<PlanContext['most']> = new Map();

/** The exchanges' prices a plan's swaps are checked against, one for the process: a read is used for ten seconds. */
const exchanges = new CexPrices();

/** book.alcor and route.alcor's swap on each chain, one for the process: the books' reads are shared between requests. */
let swaps: { cfg: IndexerConfig; books: ReturnType<typeof antelopeBooks>; quote: ReturnType<typeof routeQuoter> } | undefined;
function swapsFor(cfg: IndexerConfig) {
  if (swaps?.cfg !== cfg) swaps = { cfg, books: antelopeBooks(antelopeRpc(cfg)), quote: routeQuoter() };
  return swaps;
}

/** The node this instance reads an Antelope chain through: Telos' own, or the one configured for WAX, XPR, Vaulta. */
function antelopeRpc(cfg: IndexerConfig): (chain: string) => RpcEndpoints | null {
  return (chain) => {
    if (chain === SETTLEMENT_CHAIN) return cfg.savanna;
    const antelope = cfg.antelope.find((a) => a.chain.id === chain);
    return antelope ? { rpc: [antelope.rpc] } : null;
  };
}

/**
 * What `/v1/swap/plan` reads from Telos, the Antelope chains and NEAR this
 * instance reads. Null when the chain is not one of them, or its node does not
 * answer.
 *
 * - An account exists when it has its `userres` row: every account the system
 *   contract created has one, on Telos, WAX, XPR and Vaulta alike, and a name
 *   nobody created has none. On NEAR, when `view_account` finds it.
 * - A token's precision is its `stat` row's supply; no row, no such token.
 *
 * Both are remembered for the process: a precision once read for good, an
 * account found for ten minutes (a NEAR account can be deleted). A name not
 * found, or a node that did not answer, is asked again.
 */
let reader: { cfg: IndexerConfig; read: ChainReader } | undefined;
function readerFor(cfg: IndexerConfig): ChainReader {
  if (reader?.cfg !== cfg) {
    const read = chainReader(cfg);
    reader = {
      cfg,
      read: {
        account: remembered(10 * 60_000, (found) => found === true, read.account),
        precision: remembered(Infinity, (p) => typeof p === 'number', read.precision),
        releaseFee: remembered(60_000, (f) => f !== null, read.releaseFee),
      },
    };
  }
  return reader.read;
}

function chainReader(cfg: IndexerConfig): ChainReader {
  const rpcOf = antelopeRpc(cfg);
  return {
    async releaseFee(chain, symbol) {
      if (!cfg.courierApi) return null;
      try {
        const fees = await fetchJson(`${cfg.courierApi}/v1/fees`);
        const quoted = [fees.solana, fees.tron].find((f) => f?.id === chain);
        const token = quoted?.tokens?.find((t: { symbol: string }) => t.symbol === symbol);
        return token ? BigInt(token.withdrawal) : null;
      } catch {
        return null;
      }
    },
    async account(chain, name) {
      const near = cfg.near.find((n) => n.chain.id === chain);
      if (near) {
        try {
          await nearRpc(near.rpc, 'query', { request_type: 'view_account', finality: 'final', account_id: name });
          return true;
        } catch (err) {
          return /UNKNOWN_ACCOUNT/.test((err as Error).message) ? false : null;
        }
      }
      const rpc = rpcOf(chain);
      if (!rpc) return null;
      try {
        const rows = await getTableRows(rpc, { code: 'eosio', scope: name, table: 'userres', limit: 1 });
        return rows.length > 0;
      } catch {
        return null;
      }
    },
    async precision(chain, contract, symbol) {
      const rpc = rpcOf(chain);
      if (!rpc) return null;
      try {
        const rows = await getTableRows<{ supply: string }>(rpc, { code: contract, scope: symbol, table: 'stat', limit: 1 });
        const supply = rows.find((row) => parseAsset(row.supply).symbol === symbol);
        return supply ? parseAsset(supply.supply).precision : false;
      } catch {
        return null;
      }
    },
  };
}
