/**
 * book.alcor's markets, read from the chain: which token a `swap#<market>#<min
 * out>` leg buys, since the memo names only the market. What a swap into the
 * book gives is Alcor's router's to say (quote.ts).
 */
import { getTableRows, type RpcEndpoints } from '../net/antelope.ts';

export type BookToken = { id: number; contract: string; symbol: string; precision: number };
export type BookMarket = { id: number; base: BookToken; quote: BookToken; lot: bigint; takerBps: bigint };

export type BookReader = {
  /** The book's account, which a leg is sent to. */
  account: string;
  /** Markets open for trading, of tokens open too. */
  markets(): Promise<BookMarket[]>;
};

type TokenRow = { id: number; contract: string; sym: string; paused: number };
type MarketRow = { id: number; base_id: number; quote_id: number; lot_size: number | string; taker_bps: number; paused: number };

/** book.alcor on a chain, read from its tables: markets for a minute at a time. */
export function chainBook(chain: RpcEndpoints, account: string): BookReader {
  let cached: { at: number; markets: Promise<BookMarket[]> } | undefined;
  const read = async (): Promise<BookMarket[]> => {
    const [[config], tokens, markets] = await Promise.all([
      getTableRows<{ paused: number }>(chain, { code: account, table: 'config' }),
      getTableRows<TokenRow>(chain, { code: account, table: 'tokens' }),
      getTableRows<MarketRow>(chain, { code: account, table: 'markets' }),
    ]);
    if (config && Number(config.paused)) return [];
    const byId = new Map<number, BookToken>();
    for (const t of tokens) {
      if (Number(t.paused)) continue;
      const [precision, symbol] = t.sym.split(',');
      byId.set(Number(t.id), { id: Number(t.id), contract: t.contract, symbol, precision: Number(precision) });
    }
    return markets.flatMap((m) => {
      const base = byId.get(Number(m.base_id));
      const quote = byId.get(Number(m.quote_id));
      if (Number(m.paused) || !base || !quote) return [];
      return [{ id: Number(m.id), base, quote, lot: BigInt(m.lot_size), takerBps: BigInt(m.taker_bps) }];
    });
  };
  return {
    account,
    markets() {
      if (!cached || Date.now() - cached.at > 60_000) {
        const markets = read();
        markets.catch(() => { cached = undefined; });
        cached = { at: Date.now(), markets };
      }
      return cached.markets;
    },
  };
}
