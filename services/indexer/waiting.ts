/**
 * Deposits waiting at courier deposit addresses: arrived, not in the bridge yet.
 *
 * Until the courier forwards it into the vault, a deposit is on no chain the
 * indexer follows as the bridge's: it is a balance at an address. The courier
 * lists every such balance and why it waits (`/v1/pending`: about to go, under
 * a minimum, a forward that failed and when it tries again). Read here into the
 * store, each is an item of the activity (`waitingActivity`) and its changes
 * are events, so a deposit the courier cannot forward is found by its
 * recipient, and its sender sees why, like any transfer.
 *
 * Its key is the address and token, not the time: one balance per token waits
 * at an address, and a link to it holds while it waits, courier restarts and
 * all. Once forwarded the item is gone (event `gone`, events.ts), and the deposit
 * appears as a transfer of its own (`new`), from the same address.
 *
 * Off without `COURIER_API`.
 */
import { fetchJson } from '../../src/net/fetchJson.ts';
import { solanaByDomain, solanaById } from '../../src/chains/solana.ts';
import type { Store, WaitingDeposit } from './db.ts';

type CourierPending = Omit<WaitingDeposit, 'key' | 'address'> & { address: string; at: string };

/** Read what waits at the courier's addresses now into the store; how many items changed. */
export async function followWaiting(store: Store, courierApi: string): Promise<number> {
  const body = await fetchJson(`${courierApi}/v1/pending`);
  const items = (body.pending as CourierPending[]).map(waitingOf);
  return store.replaceWaiting(items);
}

/** An address as its chain spells it: base58 on Solana keeps its case, any other is lowercase. */
const spelled = (onSolana: boolean, address: string): string => (onSolana ? address : address.toLowerCase());

export function waitingOf(p: CourierPending): WaitingDeposit {
  const address = spelled(!!solanaByDomain(p.domain), p.at);
  return {
    key: `a:${p.chain}:${address}:${p.symbol}`,
    chain: p.chain,
    domain: p.domain,
    address,
    symbol: p.symbol,
    precision: p.precision,
    amount: p.amount,
    since: p.since,
    reason: p.reason ?? null,
    nextTry: p.nextTry ?? null,
    to: { chain: p.to.chain, recipient: spelled(!!solanaById(p.to.chain), p.to.recipient) },
    buys: p.buys ?? null,
  };
}
