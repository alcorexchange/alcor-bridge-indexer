/**
 * Paid EVM withdrawals the courier holds back, and why (its `/v1/withdrawals`).
 *
 * A withdrawal with a delivery fee is the courier's to release, and the
 * crossing reads "being delivered" — true while it is being delivered, and not
 * while the courier waits: for gas to fall to what the fee pays for (`gas`), or
 * for its own operator to have the gas (`funds`). Read here, each is a hold on
 * the crossing (`holds.ts`), so its page says so, and its owner can release it
 * now instead, paying the gas and keeping the fee.
 *
 * Kept in memory, replaced each read: it is the courier's state, not the
 * bridge's, and the courier tells it again within seconds of a restart. A
 * courier that stops answering stops holding anything after `STALE_MS`: an old
 * reading would keep a crossing waiting on a wait that may be over.
 *
 * Off without `COURIER_API`.
 */
import { fetchJson } from '../../src/net/fetchJson.ts';

export type CourierWait = {
  key: string;
  /** Registry id of the chain it is delivered on. */
  chain: string;
  /** `gas`: the fee does not cover the gas at today's price. `funds`: the courier's operator cannot pay for it. */
  reason: 'gas' | 'funds';
  /** Unix seconds it began to wait for this reason. */
  since: number;
  /** Wei per gas now, decimal. */
  gasPrice: string;
  /** `gas`: the highest wei per gas its fee pays for, two significant figures, decimal; null for `funds`. */
  coversGasPrice: string | null;
};

const STALE_MS = 10 * 60_000;

let waits = new Map<string, CourierWait>();
let readAt = 0;

/** Read what the courier holds back now; how many withdrawals wait. */
export async function followDeliveries(courierApi: string): Promise<number> {
  const body = await fetchJson(`${courierApi}/v1/withdrawals`);
  rememberDeliveries(body.waiting as CourierWait[]);
  return waits.size;
}

/** What the courier said it holds back, as of now. */
export function rememberDeliveries(list: CourierWait[], now = Date.now()): void {
  waits = new Map(list.map((w) => [w.key, w]));
  readAt = now;
}

/** Why the courier holds `key` back, if it does. */
export function courierWait(key: string, now = Date.now()): CourierWait | undefined {
  return now - readAt > STALE_MS ? undefined : waits.get(key);
}
