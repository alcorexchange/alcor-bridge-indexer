/**
 * What the user sent to a courier deposit address, for the transfer it became.
 *
 * A deposit address does not deposit what arrived: the courier forwards it to
 * the vault less its fee for the gas (and on TON the address pays its storage and
 * its code's gas out of its TON, and keeps its rent), so the transfer's `amount` is less than the user sent — 6 USDC
 * sent is 5.99412 crossing. The courier lists its forwards (`/v1/forwards`),
 * each with what came to the address for each token. Read here into `forwards`,
 * they are tied to the transfer exactly: the deposit of that token in that
 * transaction — the forward's own on an EVM chain, NEAR and Sui; on TON the
 * vault's transaction is another, and the forward's is the first of its trace
 * (`src_trace`).
 *
 * Off without `COURIER_API`: no transfer then says what was sent apart from
 * what crossed.
 */
import { fetchJson } from '../../src/net/fetchJson.ts';
import type { TonConfig } from './config.ts';
import type { Store } from './db.ts';

/**
 * Where the last read ended. Renamed on 2026-11-13, when the courier began
 * counting TON's sent from the address's messages and gave earlier forwards
 * theirs: every forward is read once again.
 */
const CURSOR = 'courier:forwards:since:2';

type CourierForward = { domain: string; tx: string; at: number; tokens: { symbol: string; sent: string }[] };

/** Read the courier's forwards since the last read into the store; how many were new or changed. */
export async function followForwards(store: Store, courierApi: string): Promise<number> {
  const since = Number(store.getMeta(CURSOR) ?? '0');
  const body = await fetchJson(`${courierApi}/v1/forwards?since=${since}`);
  const forwards: CourierForward[] = body.forwards;
  let fresh = 0;
  let last = since;
  for (const f of forwards) {
    for (const t of f.tokens) {
      if (store.putForward({ domain: f.domain, tx: f.tx, symbol: t.symbol, sent: t.sent, at: f.at })) fresh++;
    }
    last = Math.max(last, f.at);
  }
  // `since` takes the second it names: one made later in the last second read is read again, not missed.
  store.setMeta(CURSOR, String(last));
  return fresh;
}

/**
 * One-off, 2026-11-13: TON deposits written before `src_trace` was kept are
 * given it from toncenter, so their forwards find them. Remove once every live
 * database has run it.
 */
export async function traceOldTonDeposits(store: Store, ton: TonConfig): Promise<number> {
  let traced = 0;
  for (const row of store.depositsWithoutTrace(ton.chain.domain, 1000)) {
    const r = await ton.center.v3('transactions', { hash: row.src_tx!, limit: 1 });
    const trace = r.transactions?.[0]?.trace_id;
    if (!trace) {
      console.log(`[forwards] ${row.key}: toncenter has no transaction ${row.src_tx}`);
      continue;
    }
    store.upsertTransfer({ key: row.key, direction: row.direction, ref: row.ref, status: row.status, src_trace: String(trace) });
    traced++;
  }
  return traced;
}
