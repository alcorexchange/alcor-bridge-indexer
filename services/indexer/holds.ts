/**
 * A crossing that is waiting on something other than time.
 *
 * Progress estimates a step from how long it usually takes, which is right
 * while the step is running and wrong once something stops it: a deposit the
 * bridge parked and will not hand on read "credited; handing it on, 5 s" for
 * as long as it sat there. These are the stops the indexer can see:
 *
 *   held          a parked deposit still parked after `HELD_AFTER_SECONDS`.
 *                 `forward` refused it — a closed route, a leg over its
 *                 limit, a blocked depositor — and someone has to look.
 *   over-limit    a deposit the ledger will refuse to credit: on a backing
 *                 route with a cap, `backing + amount` is over it.
 *   daily-limit   a withdrawal to an EVM chain larger than what the vault will
 *                 still let out today. It waits for the limit to refill.
 *   gas-wait      a paid withdrawal the courier holds until gas falls to what
 *                 its fee pays for (deliveries.ts). Its owner may release it
 *                 now, paying the gas and keeping the fee.
 *   delivery-delayed
 *                 a paid withdrawal the courier cannot send yet: its operator
 *                 is short of gas. Ours to fix; its owner may release it too.
 *
 * `held`, `over-limit`, `delivery-delayed` and a paused withdrawal (a daily
 * limit of zero) are `stuck`: nothing moves until an operator acts. The rest
 * wait on the clock or on gas.
 *
 * The words are neutral on purpose. A deposit held because its sender is
 * blocked reads the same as any other held deposit: the page is public, and
 * the sender reads it too.
 */
import type { TransferRow } from './db.ts';
import { SETTLED } from './db.ts';
import type { CourierWait } from './deliveries.ts';

export type HoldFlag = 'held' | 'over-limit' | 'daily-limit' | 'gas-wait' | 'delivery-delayed';

export type Hold = {
  flag: HoldFlag;
  /** What is happening, in words, for the page. */
  stage: string;
  /** Unix seconds the wait should end, when it can be told; null otherwise. */
  until: number | null;
  /** Nothing moves until an operator acts. */
  stuck?: true;
};

/** What a ledger route allows right now, in canonical units. */
export type RouteRoom = {
  /** Zero means uncapped. */
  cap: bigint;
  backing: bigint;
  maxWithdrawal: bigint;
  /** A spoke's deposit unlocks what was locked; the cap does not bound it. */
  spoke: boolean;
};

/** A vault's daily outflow for one token, canonical units. */
export type Outflow = { left: bigint; perDay: bigint };

export type HoldContext = {
  now: number;
  route: (token: string | null, domain: string | null) => RouteRoom | undefined;
  /** Null for a token with no daily limit; undefined when it was not read. */
  outflow: (token: string | null, domain: string | null) => Outflow | null | undefined;
  chainName: (domain: string | null) => string;
  /** Why the courier holds a paid withdrawal back, if it does. */
  courierWait: (key: string) => CourierWait | undefined;
};

/** A parked deposit is normally forwarded in the same minute. */
export const HELD_AFTER_SECONDS = 600;

const DAY = 86_400;

export function holdOf(row: TransferRow, ctx: HoldContext): Hold | null {
  return row.direction === 'deposit' ? depositHold(row, ctx) : withdrawalHold(row, ctx);
}

function depositHold(row: TransferRow, ctx: HoldContext): Hold | null {
  if (row.status === 'parked') {
    const since = row.dst_time ?? row.src_time;
    if (ctx.now - since < HELD_AFTER_SECONDS) return null;
    return { flag: 'held', stage: 'Held for review on Telos — the funds are safe', until: null, stuck: true };
  }
  if (row.status !== 'seen' && row.status !== 'provable') return null;

  const route = ctx.route(row.token, row.domain);
  if (!route || route.spoke || route.cap === 0n || row.amount === null) return null;
  if (route.backing + BigInt(row.amount) <= route.cap) return null;
  return {
    flag: 'over-limit',
    stage: 'More than the bridge takes right now — held for review, the funds are safe',
    until: null,
    stuck: true,
  };
}

function withdrawalHold(row: TransferRow, ctx: HoldContext): Hold | null {
  if (SETTLED.includes(row.status) || row.status === 'expired' || row.amount === null) return null;
  // The vault's limit first: past it nothing goes out, whoever sends it.
  return limitHold(row, row.amount, ctx) ?? courierHold(row, ctx);
}

function limitHold(row: TransferRow, raw: string, ctx: HoldContext): Hold | null {
  const outflow = ctx.outflow(row.token, row.domain);
  if (!outflow) return null;

  const amount = BigInt(raw);
  if (amount <= outflow.left) return null;
  const chain = ctx.chainName(row.domain);
  // A limit of zero lets nothing out and never refills: an operator's stop, not a wait.
  if (outflow.perDay === 0n) {
    return { flag: 'daily-limit', stage: `Withdrawals of this token to ${chain} are paused — the funds are safe`, until: null, stuck: true };
  }
  return {
    flag: 'daily-limit',
    stage: `Over today's limit for ${chain} — it goes out when the limit resets`,
    until: ctx.now + Number(((amount - outflow.left) * BigInt(DAY) + outflow.perDay - 1n) / outflow.perDay),
  };
}

function courierHold(row: TransferRow, ctx: HoldContext): Hold | null {
  if (row.status !== 'provable') return null;
  const wait = ctx.courierWait(row.key);
  if (!wait) return null;
  const chain = ctx.chainName(row.domain);
  if (wait.reason === 'funds') {
    return { flag: 'delivery-delayed', stage: `Delivery on ${chain} delayed — the funds are safe`, until: null, stuck: true };
  }
  const covers = wait.coversGasPrice === null ? '' : `: the fee pays for up to ${gwei(BigInt(wait.coversGasPrice))} gwei`;
  return { flag: 'gas-wait', stage: `Waiting for lower gas on ${chain}${covers}`, until: null };
}

/** Wei per gas in gwei, as a person reads it: `2.1`, `0.35`, `12`. */
export function gwei(wei: bigint): string {
  const n = Number(wei) / 1e9;
  if (n >= 10) return n.toFixed(0);
  return String(Number(n.toPrecision(2)));
}

/**
 * A withdrawal large enough that an operator wants to know of it: at least
 * `share` of its route's `maxWithdrawal`. Not a hold — nothing stops it —
 * so it is read by `/health`, never shown on the crossing itself.
 */
export function isLarge(row: TransferRow, route: RouteRoom | undefined, share = 0.5): boolean {
  if (row.direction !== 'withdrawal' || !route || route.maxWithdrawal === 0n || row.amount === null) return false;
  return BigInt(row.amount) * 100n >= route.maxWithdrawal * BigInt(Math.round(share * 100));
}
