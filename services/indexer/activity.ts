/**
 * The bridge's activity as the people using it see it: one entry per transfer.
 *
 * The ledger keeps legs. A hop from Ethereum to WAX is a deposit to the hop
 * contract and the withdrawal it opens; a deposit refused on Telos is the
 * deposit and the withdrawal that sends it back. Two rows each, one transfer
 * each — counted as rows, both the number of transfers and the volume come out
 * doubled. Here every leg is folded into the transfer it belongs to:
 *
 *   hop      a journey through the hop contract, keyed by its deposit, as
 *            `/v1/hops/<key>` serves it
 *   direct   one crossing to or from Telos, keyed by its row, as
 *            `/v1/transfers/<key>` serves it — and a deposit paid to a
 *            bridgeroute order on Telos that swapped it and sent it on: the
 *            withdrawal the order opened is its leg, and the transfer is not
 *            done until that leg is paid out over there
 *
 *   address  a deposit at a courier deposit address the courier has not
 *            forwarded into the bridge yet (waiting.ts), keyed `a:…`: listed
 *            and told like a transfer, so one stuck there is found, and never
 *            counted in a sum — once forwarded it is the transfer it became
 *
 * and a leg never appears as a transfer of its own, in the feed or in a sum.
 * A withdrawal no deposit can be traced to is not a leg of anything: it is
 * listed on its own, so money waiting over there is never out of sight.
 */

import { Address } from '@ton/core';

import { SETTLEMENT_CHAIN } from './config.ts';
import { courierWait, type CourierWait } from './deliveries.ts';
import { swapBest, type SwapBest } from './swapQuotes.ts';
import { routeOf, type SwapStatus } from './swaps.ts';
import { isFactory, signupOf } from './signups.ts';
import { parseAsset } from '../../src/units.ts';
import { withdrawalKey, type Role, type Store, type SwapPayment, type SwapRow, type TransferRow, type TransferStatus, type WaitingDeposit } from './db.ts';
import { HELD_AFTER_SECONDS } from './holds.ts';
import { journey, startOf } from './hops.ts';
import { transferProgress, type Progress, type ProgressContext } from './progress.ts';
import { tronHex } from '../../src/chains/tron.ts';
import { tonAccount } from '../../src/ton/address.ts';
import { decimalAmount, decimalUnits } from '../../src/units.ts';

export const STATES = ['in_progress', 'action_needed', 'delivered', 'returned'] as const;
export type ActivityState = (typeof STATES)[number];

export type Activity = {
  /** The deposit's key for a hop, the row's key for a direct transfer, `a:…` for one waiting at a deposit address. */
  key: string;
  kind: 'direct' | 'hop' | 'address';
  /** Who sent it: an EVM address or an Antelope account. */
  from: { chain: string | null; address: string | null };
  /** Who gets it on the chain it ends on. Null where a refused hop's memo did not say. */
  to: { chain: string | null; recipient: string | null };
  /** Null for a token this build has no listing for. */
  asset: { symbol: string; precision: number } | null;
  /** What crossed: a decimal string in `asset.precision`, never a float. */
  amount: string | null;
  /**
   * What the sender sent, decimal like `amount`. Through a courier deposit
   * address more than `amount`: the courier forwarded it less its fee for the
   * gas (on TON the address also pays its storage, its gas and its rent out of
   * its TON: `sent` counts what came to it). Any other
   * transfer sent what crossed, and `sent` is `amount`.
   */
  sent: string | null;
  state: ActivityState;
  waitingOn: Progress['waitingOn'];
  /**
   * Stopped until someone acts — on the bridge's side (a hold, a paused route,
   * a courier out of gas), or, at a deposit address, whoever it waits on past
   * `HELD_AFTER_SECONDS` (`stuckAtAddress`). Absent while it moves. `state`
   * stays `in_progress`: `action_needed` is only a release for the user to sign.
   */
  stuck?: true;
  stage: string;
  /** 0–100. Counted confirmations move it a block at a time, an estimate in steps of five. */
  percent: number;
  /** Counted from the chain (true) or estimated from measured timings (false). */
  exact: boolean;
  /**
   * Unix seconds when the bridge's own part should be done; null when finished
   * or waiting on a person. A moment rather than a countdown, so an item pushed
   * to a page does not go stale: count down to it.
   */
  etaAt: number | null;
  /** When it was sent, on the chain it was sent from. */
  startedAt: number;
  /** When it landed where it ended: delivered, or back with the sender. Null until then, or where unrecorded. */
  finishedAt: number | null;
  srcTx: string | null;
  /** The transaction that paid it out where it ended. */
  dstTx: string | null;
  /**
   * A swap the transfer pays for: on Telos in the middle of it (a deposit to
   * bridgeroute there), or on the last chain, where it was paid out to
   * bridgeroute and `to.recipient` is the account the order delivers to. The
   * token it buys is known from the start — the memo names it
   * (`<to>|<least>@<contract>|…`). Absent on any other transfer, and on a swap
   * whose memo names none.
   */
  swap?: ActivitySwap;
  /**
   * An account the transfer pays for: it was paid to Alcor's account factory on
   * the last chain (signups.ts), and `to.recipient` is the account the
   * factory's request names — null where the indexer saw no request (a
   * withdrawal's memo is not kept). Absent on any other transfer.
   */
  signup?: { account: string | null; factory: string };
  /**
   * A swap on the way (a deposit to bridgeroute on Telos): its steps in order —
   * into Telos, the swap, the way on to the last chain (or back, when the swap
   * did not go) — each with its own transaction and time, and the one under way
   * with its stage and ETA. Absent on any other transfer.
   */
  steps?: ActivityStep[];
  /**
   * At a courier deposit address, not forwarded into the bridge yet (kind
   * `address`): why it waits — null while it is simply about to go — and, after
   * a forward that failed, the unix second of the next try. Absent on any other.
   */
  waiting?: { reason: string | null; nextTry: number | null };
  /**
   * Its withdrawal is paid for and the courier holds it back (`deliveries.ts`):
   * the withdrawal's `key`, to release it by from `/v1/proofs/<key>` — paying
   * the gas, keeping the fee — and why: `gas`, until gas falls to
   * `coversGasPrice` wei per gas, what its fee pays for; `funds`, the courier's
   * own gas. The gas price now is the transfer's (`/v1/transfers/<key>`):
   * here it would be an event every block. Absent when nothing is held back.
   */
  delivery?: { key: string; reason: CourierWait['reason']; since: number; coversGasPrice: string | null };
  /**
   * Which telling of it this is: the id of the last event about it (events.ts),
   * 0 when none is kept. Of two copies of one transfer — a page read a few
   * seconds ago, an event from the stream — the higher `rev` is the newer, so a
   * page puts them together without guessing. Stamped where the API serves an
   * item (`stamped`), never by the fold: a reading compares what a person sees.
   */
  rev?: number;
};

/** A swap a transfer pays for, as `Activity.swap` carries it. */
export type ActivitySwap = {
  /** The token it buys, and its contract where the order is; null where the memo does not say (a deposit address's). */
  symbol: string;
  contract: string | null;
  /** What it bought, decimal; null until it swapped, and when it gave the token back. */
  amount: string | null;
  /** Where the order is, by registry id: `telos`, or the last chain. */
  chain: string;
  /** How the order ended (swaps.ts `SwapStatus`: `swapped`, `expired`…); null while it is open or not yet opened. */
  outcome: SwapStatus | null;
};

/** One step of a swap on the way, as `Activity.steps` lists them. */
export type ActivityStep = {
  /** `in` into Telos; `swap` the order on Telos; `out` on to the last chain; `back` the token returned, unswapped. */
  step: 'in' | 'swap' | 'out' | 'back';
  state: 'done' | 'now' | 'next' | 'failed';
  /** Where it happens, by registry id. */
  chain: string | null;
  /** Its transaction once there is one: the deposit's, the order's ending, the payout's. */
  tx: string | null;
  /** Unix seconds it was done; null until then. */
  at: number | null;
  /** While it is the one under way: its stage, how far, and when it should be done. */
  stage: string | null;
  etaAt: number | null;
  exact: boolean;
  /** `swap`: what arrived (`5.000000000 GRAM@wrap.alcor`), the least asked, and what the order delivered. */
  input?: string | null;
  least?: string | null;
  paid?: { to: string; asset: string }[];
  /**
   * `swap`, while the order is open: its deadline (unix seconds) — past it the
   * token goes back as it arrived — and what the best route pays now
   * (swapQuotes.ts), null while not quoted. Under `least`, the order waits for
   * the price, and the item's `waitingOn` is `price`.
   */
  deadline?: number | null;
  best?: SwapBest | null;
  /** `out` and `back`: what reaches the recipient, decimal, the courier's fee out of it; and that fee. */
  amount?: string | null;
  fee?: string | null;
};

export type ActivityContext = {
  /** The hop contract; deposits to it are journeys. */
  hop: string | undefined;
  /** bridgeroute on Telos; a deposit to it is a swap on the way (`swapActivity`). */
  route?: string | undefined;
  chainOf: (domain: string | null) => string | null;
  asset: (token: string | null, domain: string | null) => { symbol: string; precision: number } | undefined;
  progress: ProgressContext;
};

const DELIVERED: TransferStatus[] = ['credited', 'forwarded', 'released'];
/** `seized`: a deposit a block held, returned by the owner to whoever it was taken from. */
const RETURNED: TransferStatus[] = ['bounced', 'seized', 'expired', 'refunded'];

/** How far along, as an item carries it. */
const along = (p: Progress, now: number) => ({
  waitingOn: p.waitingOn,
  ...(p.stuck ? { stuck: true as const } : {}),
  stage: p.stage,
  percent: p.percent,
  exact: p.exact,
  etaAt: p.etaSeconds === null ? null : now + p.etaSeconds,
});

/** Not finished: whose move it is decides between the two open states. */
const open = (p: Progress): ActivityState => (p.waitingOn === 'user' ? 'action_needed' : 'in_progress');

/** What the courier holds back of the withdrawal an item ends in, as the item carries it. */
function deliveryOf(row: TransferRow | null | undefined): Pick<Activity, 'delivery'> {
  if (row?.direction !== 'withdrawal' || row.status !== 'provable') return {};
  const w = courierWait(row.key);
  return w ? { delivery: { key: w.key, reason: w.reason, since: w.since, coversGasPrice: w.coversGasPrice } } : {};
}

/** One row's state, as a person reads it: where it ended, or whose move it is. */
export const stateOf = (row: TransferRow, progress: Progress): ActivityState =>
  DELIVERED.includes(row.status) ? 'delivered' : RETURNED.includes(row.status) ? 'returned' : open(progress);

/** Newest first; the key breaks a tie, so a cursor always lands in one place. */
export function newestFirst(a: Activity, b: Activity): number {
  return b.startedAt - a.startedAt || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
}

/**
 * The items with their `rev`, read in the same tick as they were folded: an
 * event recorded after the fold has a higher id, and its copy wins.
 */
export function stamped(store: Store, items: Activity[]): Activity[] {
  const revs = store.revs();
  return items.map((a) => ({ ...a, rev: revs.get(a.key) ?? 0 }));
}

/** One item with its `rev`; see `stamped`. */
export const stampedOne = (store: Store, a: Activity): Activity => ({ ...a, rev: store.revOf(a.key) });

/** Every transfer the store knows, newest first. */
export function activities(store: Store, ctx: ActivityContext): Activity[] {
  const rows = store.allTransfers();

  // A refused deposit is sent back by a withdrawal opened in the transaction
  // that refuses it, and that transaction is the deposit's `dst_tx`.
  const bySrcTx = new Map<string, TransferRow>();
  for (const r of rows) if (r.direction === 'withdrawal' && r.src_tx) bySrcTx.set(r.src_tx, r);
  const backOf = (d: TransferRow) => (d.status === 'bounced' && d.dst_tx ? bySrcTx.get(d.dst_tx) : undefined);

  const legs = new Set<string>();
  for (const r of rows) {
    if (r.direction === 'deposit') {
      const back = backOf(r);
      if (back) legs.add(back.key);
    } else if (rootOf(store, r, ctx)?.key !== r.key) {
      legs.add(r.key);
    }
  }

  return rows
    .filter((r) => !legs.has(r.key))
    .map((r) => activityOfRoot(store, r, ctx, backOf))
    .sort(newestFirst);
}

/** What waits at the courier's deposit addresses, as items: never in `activities`, which the sums are made of. */
export function waitingActivities(store: Store, ctx: ActivityContext): Activity[] {
  return store.allWaiting().map((w) => waitingActivity(w, ctx));
}

/** The courier's reason for a deposit too small to go: it waits for more, for as long as it takes. */
const UNDER_MINIMUM = 'under the minimum of its route';
/** The courier's reason for a deposit a screen held (courier deposits.ts `sanctionsHold`). */
const SANCTIONED = 'sanctioned:';

/**
 * What the page says of a deposit at its address. A screen's verdict names an
 * address and why it was held: the feed is public, so it reads like any other
 * hold (holds.ts) — the operator has the verdict in the incident, and the
 * item's `waiting.reason` keeps it for the depositor's own page.
 */
function addressStage(reason: string | null): string {
  if (!reason) return 'At the deposit address — forwarding it into the bridge';
  if (reason.startsWith(SANCTIONED)) return 'Held for review at the deposit address — the funds are safe';
  return `At the deposit address: ${reason}`;
}

/**
 * A deposit the courier would not forward, still at its address after
 * `HELD_AFTER_SECONDS`: held on a screen, refused, over a cap, a name taken.
 * Too small to go is not stuck — dust waits for more, for good.
 */
function stuckAtAddress(w: WaitingDeposit, now: number): boolean {
  return w.reason !== null && !w.reason.startsWith(UNDER_MINIMUM) && now - w.since >= HELD_AFTER_SECONDS;
}

/** A deposit at a courier deposit address: the bridge's next, not under way in it yet. */
function waitingActivity(w: WaitingDeposit, ctx: ActivityContext): Activity {
  const amount = decimalAmount(BigInt(w.amount), w.precision);
  return {
    key: w.key,
    kind: 'address',
    from: { chain: ctx.chainOf(w.domain) ?? w.chain, address: w.address },
    to: { chain: w.to.chain, recipient: w.to.recipient },
    asset: { symbol: w.symbol, precision: w.precision },
    amount,
    sent: amount,
    state: 'in_progress',
    waitingOn: 'bridge',
    ...(stuckAtAddress(w, ctx.progress.now) ? { stuck: true as const } : {}),
    stage: addressStage(w.reason),
    percent: 0,
    exact: false,
    etaAt: null,
    startedAt: w.since,
    finishedAt: null,
    srcTx: null,
    dstTx: null,
    ...(w.buys ? { swap: { symbol: w.buys, contract: null, amount: null, chain: SETTLEMENT_CHAIN, outcome: null } } : {}),
    ...(isFactory(w.to.chain, w.to.recipient) ? { signup: { account: null, factory: w.to.recipient } } : {}),
    waiting: { reason: w.reason, nextTry: w.nextTry },
  };
}

/** The item a transfer's own row makes: a hop's journey, an order's way on, or the row as it is. */
function activityOfRoot(
  store: Store,
  row: TransferRow,
  ctx: ActivityContext,
  backOf: (d: TransferRow) => TransferRow | undefined,
): Activity {
  const a = activityOfRow(store, row, ctx, backOf);
  return { ...a, sent: sentOf(store, row, a) };
}

function activityOfRow(
  store: Store,
  row: TransferRow,
  ctx: ActivityContext,
  backOf: (d: TransferRow) => TransferRow | undefined,
): Omit<Activity, 'sent'> {
  // A seized deposit went back where the owner sent it, not where its memo asked.
  if (row.status === 'seized') return directActivity(store, row, ctx, backOf);
  if (row.direction === 'deposit' && ctx.hop !== undefined && row.account === ctx.hop) return hopActivity(store, row, ctx, backOf);
  if (row.direction === 'deposit' && ctx.route !== undefined && row.account === ctx.route) return swapActivity(store, row, ctx);
  const onward = row.direction === 'deposit' ? onwardOf(store, row, ctx) : [];
  return onward.length ? orderActivity(store, row, onward, ctx) : directActivity(store, row, ctx, backOf);
}

/** What the sender sent: a courier forward's, for the deposit it made; else what crossed. */
function sentOf(store: Store, row: TransferRow, a: Pick<Activity, 'asset' | 'amount'>): string | null {
  const forwarded = row.direction === 'deposit' && a.asset ? store.forwardSent(row, a.asset.symbol) : undefined;
  return forwarded !== undefined && a.asset ? decimalAmount(forwarded, a.asset.precision) : a.amount;
}

/** `GRAM` out of `133.955000000 GRAM@wrap.alcor`. */
const symbolOf = (asset: string): string => asset.split('@')[0].split(' ')[1] ?? '';

/** `133.955` out of `133.955000000 GRAM@wrap.alcor`: decimal, as an item writes amounts. */
function amountOf(asset: string): string {
  const { units, precision } = parseAsset(asset.split('@')[0]);
  return decimalAmount(units, precision);
}

/** Where bridgeroute pays a venue's fee: not a delivery to anybody. */
const FEES = 'fees.alcor';

/** `alien.worlds` out of `0.4424 TLM@alien.worlds`; null when it names none. */
const contractOf = (asset: string | null | undefined): string | null => asset?.split('@')[1] || null;

/**
 * The token an order buys, from what it asked for at least — the order's own,
 * or before it opens the memo's (`<to>|<least>@<contract>|…`).
 */
export function boughtBy(order: SwapRow | undefined, memo: string | null): { symbol: string; contract: string | null } | undefined {
  const least = order?.least || (memo ?? '').split('|')[1];
  const symbol = least ? symbolOf(least) : '';
  return /^[A-Z]{1,7}$/.test(symbol) ? { symbol, contract: contractOf(least) } : undefined;
}

/** An order as a transfer carries it: the token bought, and once it swapped, how much of it went where it was going. */
function swapOf(order: SwapRow | undefined, token: { symbol: string; contract: string | null }, chain: string): ActivitySwap {
  const outcome = (order?.outcome ?? null) as SwapStatus | null;
  const paid: SwapPayment[] = order?.paid ? JSON.parse(order.paid) : [];
  const bought = outcome === 'swapped' ? paid.find((p) => symbolOf(p.asset) === token.symbol && p.to !== FEES) : undefined;
  return { ...token, amount: bought ? amountOf(bought.asset) : null, chain, outcome };
}


/**
 * Who a transfer reaches in the end, and what was done with it there, when it
 * was paid out to a contract acting for somebody: bridgeroute on the last
 * chain, whose order swaps it and delivers to the account it names, or an
 * account factory, whose memo names the account it makes. Anyone else is the
 * recipient as paid.
 *
 * The order is found by the payout's transaction (`swapByPayout`); before it
 * opens, the memo the payout carries says the same: `<to>|<least>|<deadline>`.
 * Bridgeroute on Telos is a swap on the way, told by `swapActivity`.
 */
function endingAt(
  store: Store,
  chain: string | null,
  recipient: string | null,
  payoutTx: string | null | undefined,
  memo: string | null,
): { recipient: string | null } & Pick<Activity, 'swap' | 'signup'> {
  if (chain && chain !== SETTLEMENT_CHAIN && recipient && recipient === routeOf(chain)) {
    const order = payoutTx ? store.swapByPayout(payoutTx) : undefined;
    const to = order?.recipient || (memo ?? '').split('|')[0] || null;
    const token = boughtBy(order, memo);
    return { recipient: to ?? recipient, ...(token ? { swap: swapOf(order, token, chain) } : {}) };
  }
  const signup = signupOf(chain, recipient, memo);
  if (signup) return { recipient: signup.account ?? recipient, signup };
  return { recipient };
}

/**
 * The withdrawals a deposit's bridgeroute order sent on, oldest first: the one
 * the order opened when it ended, then each way back the hop contract opened
 * for it. Empty for a deposit no order on Telos took, or one that ended there.
 */
function onwardOf(store: Store, deposit: TransferRow, ctx: ActivityContext): TransferRow[] {
  const order = deposit.dst_tx ? store.swapByPayout(deposit.dst_tx) : undefined;
  if (!order?.closed_tx) return [];
  const out: TransferRow[] = [];
  for (const key of store.withdrawalsOpenedIn(order.closed_tx)) {
    const leg = store.getTransfer(key);
    if (!leg || rootOf(store, leg, ctx)?.key !== deposit.key) continue;
    out.push(leg);
    for (let h = store.hopAfter(leg.ref); h && out.length < 1000; h = store.hopAfter(h.id)) {
      const back = store.getTransfer(withdrawalKey(h.id));
      if (back) out.push(back);
    }
  }
  return out;
}

/**
 * A deposit an order on Telos swapped and sent on: delivered only once its leg
 * is paid out over there, and until then as far along as that leg — waiting on
 * the person when they release it themselves.
 */
function orderActivity(store: Store, row: TransferRow, onward: TransferRow[], ctx: ActivityContext): Omit<Activity, 'sent'> {
  const [first, last] = [onward[0], onward.at(-1)!];
  const end = endingAt(store, ctx.chainOf(first.domain), first.evm_address, first.dst_tx, first.memo);
  const returning = onward.length > 1;
  const p = transferProgress(last, ctx.progress);
  const done = last.status === 'released';
  const state: ActivityState = done ? (returning ? 'returned' : 'delivered') : open(p);
  return {
    key: row.key,
    kind: 'direct',
    from: { chain: ctx.chainOf(row.domain), address: row.evm_address },
    to: { chain: ctx.chainOf(first.domain), recipient: end.recipient },
    ...priced(row, ctx),
    state,
    ...along(done ? p : { ...p, percent: 50 + Math.round(p.percent / 2) }, ctx.progress.now),
    startedAt: row.src_time,
    finishedAt: done ? last.dst_time : null,
    srcTx: row.src_tx,
    dstTx: done ? last.dst_tx : null,
    ...(end.swap ? { swap: end.swap } : {}),
    ...(end.signup ? { signup: end.signup } : {}),
    ...deliveryOf(last),
  };
}

/** `3.374413 USDC` under `3.382545 USDC@wrap.alcor`: the best route pays less than the order's least. */
const underLeast = (out: string, least: string): boolean =>
  parseAsset(out).units < parseAsset(least.split('@')[0]).units;

/**
 * A deposit to bridgeroute on Telos — a swap on the way, from a deposit
 * address or a planned swap — as one transfer from the chain it was sent on to
 * where the token bought goes: in progress until it is there, through every
 * step, and not `delivered` when it reaches Telos, where it only waits for its
 * swap. Its `steps` say each one: into Telos, the order, the way on — or the
 * way back, when the order gave the token back unswapped.
 *
 * Where it goes comes from the order once it is open, before that from the
 * deposit's memo, whose first part is the place: `<domain>:<recipient>`, or an
 * account on Telos.
 */
function swapActivity(store: Store, row: TransferRow, ctx: ActivityContext): Omit<Activity, 'sent'> {
  const now = ctx.progress.now;
  const order = row.dst_tx ? store.swapByPayout(row.dst_tx) : undefined;
  const legs = onwardOf(store, row, ctx);
  const leg = legs.at(-1);
  const inP = transferProgress(row, ctx.progress);
  const credited = DELIVERED.includes(row.status);
  const bounced = RETURNED.includes(row.status);
  const outcome = order?.outcome ?? null;
  const swapped = outcome === 'swapped';
  const paid: { to: string; asset: string }[] = order?.paid ? JSON.parse(order.paid) : [];
  // What the order delivered went where it went (the recipient, or `back` for a token given back); before, where it was asked to.
  const place = paid[0]?.to ?? order?.recipient ?? (row.memo ?? '').split('|')[0];
  const far = place.includes(':');
  const [domain, recipient] = far ? place.split(':') : [null, place];
  const legP = leg ? transferProgress(leg, ctx.progress) : null;
  const legDone = leg?.status === 'released';
  const best = order && !outcome ? swapBest(order.chain, order.id) : null;

  // Where it stands, and what is under way.
  let state: ActivityState;
  let current: Progress;
  let percent: number;
  if (bounced) {
    state = 'returned';
    current = inP;
    percent = inP.percent;
  } else if (!credited) {
    state = open(inP);
    current = inP;
    percent = Math.round(inP.percent * 0.45);
  } else if (!outcome) {
    state = 'in_progress';
    current = best && order?.least && underLeast(best.out, order.least)
      ? { stage: 'Waiting for the price', percent: 50, etaSeconds: null, exact: false, waitingOn: 'price' }
      : { stage: 'Swapping', percent: 50, etaSeconds: null, exact: false, waitingOn: 'bridge' };
    percent = 50;
  } else if (!far) {
    // Delivered, or given back, on Telos itself: an account there.
    state = swapped ? 'delivered' : 'returned';
    current = { stage: swapped ? 'Swapped' : 'Returned', percent: 100, etaSeconds: null, exact: true, waitingOn: null };
    percent = 100;
  } else if (!leg || !legP) {
    state = 'in_progress';
    current = { stage: swapped ? 'Swapped' : 'Returning', percent: 50, etaSeconds: null, exact: false, waitingOn: 'bridge' };
    percent = 50;
  } else if (legDone) {
    state = swapped ? 'delivered' : 'returned';
    current = legP;
    percent = 100;
  } else {
    state = open(legP);
    current = legP;
    percent = 50 + Math.round(legP.percent / 2);
  }

  const under = (p: Progress) => ({
    stage: p.stage,
    etaAt: p.etaSeconds === null ? null : now + p.etaSeconds,
    exact: p.exact,
  });
  const quiet = { stage: null, etaAt: null, exact: false };
  const steps: ActivityStep[] = [
    {
      step: 'in',
      state: bounced ? 'failed' : credited ? 'done' : 'now',
      chain: ctx.chainOf(row.domain),
      tx: row.src_tx,
      at: credited ? row.dst_time : null,
      ...(credited || bounced ? quiet : under(inP)),
    },
    {
      step: 'swap',
      state: bounced ? 'failed' : !credited ? 'next' : !outcome ? 'now' : swapped ? 'done' : 'failed',
      chain: SETTLEMENT_CHAIN,
      tx: order?.closed_tx ?? null,
      at: order?.closed_at ?? null,
      ...(credited && !outcome ? { ...quiet, stage: current.stage } : quiet),
      input: order?.input ?? null,
      least: order?.least ?? null,
      paid,
      ...(order && !outcome ? { deadline: order.deadline, best } : {}),
    },
  ];
  if (far && !bounced) {
    const asset = leg ? ctx.asset(leg.token, leg.domain) : undefined;
    const net = leg?.amount && asset ? BigInt(leg.amount) - BigInt(leg.fee ?? '0') : null;
    steps.push({
      step: swapped || !outcome ? 'out' : 'back',
      state: legDone ? 'done' : leg ? 'now' : 'next',
      chain: ctx.chainOf(leg?.domain ?? domain),
      tx: legDone ? leg!.dst_tx : null,
      at: legDone ? leg!.dst_time : null,
      ...(leg && legP && !legDone ? under(legP) : quiet),
      amount: net !== null && asset ? decimalAmount((net > 0n ? net : 0n).toString(), asset.precision) : null,
      fee: leg?.fee ?? null,
    });
  }

  const done = state === 'delivered' || state === 'returned';
  const token = boughtBy(order, row.memo);
  return {
    key: row.key,
    kind: 'direct',
    from: { chain: ctx.chainOf(row.domain), address: row.evm_address },
    to: { chain: far ? ctx.chainOf(domain) : SETTLEMENT_CHAIN, recipient: leg?.evm_address ?? recipient ?? null },
    ...priced(row, ctx),
    state,
    ...along({ ...current, percent }, now),
    startedAt: row.src_time,
    finishedAt: done ? (leg?.dst_time ?? order?.closed_at ?? row.dst_time ?? null) : null,
    srcTx: row.src_tx,
    dstTx: done ? (leg?.dst_tx ?? order?.closed_tx ?? null) : null,
    ...(token ? { swap: swapOf(order, token, SETTLEMENT_CHAIN) } : {}),
    steps,
    ...deliveryOf(leg),
  };
}

/** Where a row ended, if it has: the payout, or the way back to the sender. */
function ending(row: TransferRow, backOf: (d: TransferRow) => TransferRow | undefined) {
  if (DELIVERED.includes(row.status)) return { at: row.dst_time, tx: row.dst_tx };
  if (row.status === 'refunded') return { at: null, tx: row.refund_tx };
  if (row.status === 'seized') return { at: null, tx: row.dst_tx };
  const back = backOf(row);
  if (back?.status === 'released') return { at: back.dst_time, tx: back.dst_tx };
  return { at: null, tx: null };
}

function priced(row: TransferRow, ctx: ActivityContext) {
  const asset = ctx.asset(row.token, row.domain) ?? null;
  return {
    asset: asset && { symbol: asset.symbol, precision: asset.precision },
    amount: asset && row.amount !== null ? decimalAmount(row.amount, asset.precision) : null,
  };
}

function directActivity(
  store: Store,
  row: TransferRow,
  ctx: ActivityContext,
  backOf: (d: TransferRow) => TransferRow | undefined,
): Omit<Activity, 'sent'> {
  const progress = transferProgress(row, ctx.progress);
  const far = ctx.chainOf(row.domain);
  const deposit = row.direction === 'deposit';
  const end = ending(row, backOf);
  const to = deposit ? { chain: SETTLEMENT_CHAIN, recipient: row.account } : { chain: far, recipient: row.evm_address };
  const reaches = endingAt(store, to.chain, to.recipient, row.dst_tx, row.memo);
  return {
    key: row.key,
    kind: 'direct',
    from: deposit ? { chain: far, address: row.evm_address } : { chain: SETTLEMENT_CHAIN, address: row.account },
    to: { chain: to.chain, recipient: reaches.recipient },
    ...priced(row, ctx),
    state: stateOf(row, progress),
    ...along(progress, ctx.progress.now),
    startedAt: row.src_time,
    finishedAt: end.at,
    srcTx: row.src_tx,
    dstTx: end.tx,
    ...(reaches.swap ? { swap: reaches.swap } : {}),
    ...(reaches.signup ? { signup: reaches.signup } : {}),
    ...deliveryOf(row),
  };
}

function hopActivity(store: Store, row: TransferRow, ctx: ActivityContext, backOf: (d: TransferRow) => TransferRow | undefined): Omit<Activity, 'sent'> {
  const j = journey(store, row.key, (r) => r, ctx.chainOf, ctx.hop, ctx.progress)!;
  const last = j.legs.at(-1)?.transfer;
  const state: ActivityState =
    j.status === 'delivered' ? 'delivered'
      : j.status === 'returned' || j.status === 'bounced' ? 'returned'
        : open(j.progress);
  // Refused on Telos, it ends where a direct deposit would; otherwise where its last leg was paid out.
  let end: { at: number | null; tx: string | null } = { at: null, tx: null };
  if (j.status === 'bounced') end = ending(row, backOf);
  else if ((j.status === 'delivered' || j.status === 'returned') && last) end = { at: last.dst_time, tx: last.dst_tx };
  // The leg out is the first; its payout over there is what bridgeroute or a factory took.
  const reaches = endingAt(store, j.to?.chain ?? null, j.to?.recipient ?? null, j.legs[0]?.transfer?.dst_tx, j.memo);
  return {
    key: row.key,
    kind: 'hop',
    from: { chain: ctx.chainOf(row.domain), address: row.evm_address },
    to: { chain: j.to?.chain ?? null, recipient: reaches.recipient },
    ...priced(row, ctx),
    state,
    ...along(j.progress, ctx.progress.now),
    startedAt: row.src_time,
    finishedAt: end.at,
    srcTx: row.src_tx,
    dstTx: end.tx,
    ...(reaches.swap ? { swap: reaches.swap } : {}),
    ...(reaches.signup ? { signup: reaches.signup } : {}),
    ...deliveryOf(last),
  };
}

/** Whether `id` is a key (`d:`, `w:`, `v:`, `a:`) rather than a transaction: no chain's transaction has a colon. */
const isKey = (id: string) => /^[dwva]:/.test(id);

/**
 * The one transfer any of its keys belongs to: a direct crossing by its row, a
 * hop by its deposit or any of its legs, an order's way on by its deposit or
 * its legs, a refused deposit by the withdrawal that sent it back, a rollback
 * (`v:<id>`) by its withdrawal. Undefined for a key the store does not know,
 * and for a withdrawal of the hop contract whose hop is not stored yet — the
 * same rows `activities` leaves out.
 *
 * Anything else is taken for a transaction, and found by any transaction of
 * the transfer (`rootOfTx`).
 */
export function activityOf(store: Store, key: string, ctx: ActivityContext): Activity | undefined {
  if (key.startsWith('a:')) {
    const w = store.getWaiting(key);
    return w && waitingActivity(w, ctx);
  }
  const root = rootRowOf(store, key, ctx);
  if (!root) return undefined;
  const backOf = (d: TransferRow) => {
    const back = d.status === 'bounced' && d.dst_tx ? store.withdrawalsOpenedIn(d.dst_tx)[0] : undefined;
    return back === undefined ? undefined : store.getTransfer(back);
  };
  return activityOfRoot(store, root, ctx, backOf);
}

const rootOfRow = (store: Store, row: TransferRow | undefined, ctx: ActivityContext) => row && rootOf(store, row, ctx);

/**
 * The row a transfer is keyed by, from its key, a key of any of its rows (a
 * rollback `v:7` as its withdrawal), or any of its transactions.
 */
export function rootRowOf(store: Store, id: string, ctx: ActivityContext): TransferRow | undefined {
  return isKey(id)
    ? rootOfRow(store, store.getTransfer(id.startsWith('v:') ? withdrawalKey(id.slice(2)) : id), ctx)
    : rootOfTx(store, id, ctx);
}

/**
 * The ways a transaction pasted as `text` may be spelled in the store. A hex
 * hash, in any case, with or without `0x`: as an EVM chain's (`0x`, lowercase),
 * an Antelope chain's (bare, lowercase) and TON's (base64, as toncenter spells
 * it; explorers show it in hex). A base64 one in its URL-safe form or unpadded:
 * as TON's. Anything else as it is — base58 (Sui, NEAR, Solana) is
 * case-sensitive, and never lowercased.
 */
export function txSpellings(text: string): string[] {
  const t = text.trim();
  if (!t) return [];
  const out = new Set([t]);
  const hex = /^(?:0x)?([0-9a-f]{64})$/i.exec(t)?.[1]?.toLowerCase();
  if (hex) {
    out.add(`0x${hex}`);
    out.add(hex);
    out.add(Buffer.from(hex, 'hex').toString('base64'));
  } else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(t)) {
    const bytes = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (bytes.length === 32) out.add(bytes.toString('base64'));
  }
  return [...out];
}

/**
 * The transfer a transaction belongs to: any transaction of any of its rows
 * (`Store.transfersOfTx`), folded as a key is (`rootOf`), so a leg's answers
 * the whole journey. One transaction can touch several transfers — a
 * transaction on Telos opening several withdrawals. Those that fold to
 * different transfers are told apart by: one the transaction started (it is a
 * row's `src_tx`) before one it only paid out or refunded; then the one sent
 * first; then by key.
 */
function rootOfTx(store: Store, tx: string, ctx: ActivityContext): TransferRow | undefined {
  let best: { root: TransferRow; started: boolean } | undefined;
  for (const { key, started } of store.transfersOfTx(txSpellings(tx))) {
    const root = rootOfRow(store, store.getTransfer(key), ctx);
    if (!root) continue;
    const better = !best
      || (started !== best.started ? started
        : root.src_time !== best.root.src_time ? root.src_time < best.root.src_time
          : root.key < best.root.key);
    if (better) best = { root, started };
  }
  return best?.root;
}

/**
 * The row a transfer is keyed by, for any of its rows; the rules `activities`
 * folds legs by. A hop no deposit can be traced to is its own transfer;
 * undefined for a withdrawal of the hop contract whose hop is not stored yet.
 */
function rootOf(store: Store, row: TransferRow, ctx: ActivityContext): TransferRow | undefined {
  if (row.direction === 'deposit') return row;
  const refused = row.src_tx ? store.bouncedBy(row.src_tx) : undefined;
  if (refused) return refused;
  const hop = store.getHop(row.ref);
  if (!hop) return ctx.hop !== undefined && row.account === ctx.hop ? undefined : row;
  const start = startOf(store, hop);
  return (start !== null && store.getTransfer(start)) || row;
}

// --- the feed ---------------------------------------------------------------------

export type ActivityFilter = {
  chain?: string;
  asset?: string;
  state?: ActivityState;
  /** Only what waits on someone: `action_needed`, or `stuck`. */
  attention?: boolean;
  /** The start of an address or an account, at either end; a whole TON address in any of its forms. */
  party?: string;
  /** The party only as the sender, or only as the recipient; unset, either. */
  role?: Role;
};

/**
 * A party as transfers spell it: a TON address in any form (`UQ…`, `EQ…`, `0:…`)
 * as `0x` and its 64 hex digits; a whole Tron address (`T…`, its checksum good)
 * as `0x` and its 20 bytes, as the ledger keeps it; anything else lowercased —
 * an EVM address in any case, an account, or the start of either.
 */
/** A whole Tron mainnet address: base58, 34 characters from `T`. */
const TRON_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

export function partyOf(text: string): string {
  const t = text.trim();
  if (TRON_ADDRESS.test(t)) {
    try {
      return tronHex(t);
    } catch {
      // shaped like one, a bad checksum: the start of something else
    }
  }
  if (!Address.isFriendly(t) && !Address.isRaw(t)) return t.toLowerCase();
  try {
    Address.parse(t);
  } catch {
    return t.toLowerCase(); // shaped like one, and no TON address: the start of another name
  }
  return tonAccount(t); // off the basechain it throws: the bridge pays nobody there
}

/** Whether `a` has `party` (as `partyOf` spells it, or the start of it) at the end `role` asks, or either. */
export function hasParty(a: Pick<Activity, 'from' | 'to'>, party: string, role?: Role, whole = false): boolean {
  const is = (name: string | null | undefined) => !!name && (whole ? name.toLowerCase() === party : name.toLowerCase().startsWith(party));
  return (role !== 'recipient' && is(a.from.address)) || (role !== 'sender' && is(a.to.recipient));
}

const encodeCursor = (a: Activity) => Buffer.from(`${a.startedAt}|${a.key}`).toString('base64url');

function decodeCursor(cursor: string): Pick<Activity, 'startedAt' | 'key'> {
  const text = Buffer.from(cursor, 'base64url').toString();
  const bar = text.indexOf('|');
  const startedAt = Number(text.slice(0, bar));
  if (bar < 1 || !Number.isSafeInteger(startedAt)) throw new Error('cursor is not one this API handed out');
  return { startedAt, key: text.slice(bar + 1) };
}

export function feed(all: Activity[], filter: ActivityFilter, limit: number, cursor?: string) {
  const party = filter.party?.trim() ? partyOf(filter.party) : undefined;
  const symbol = filter.asset?.toUpperCase();
  const matching = all.filter((a) =>
    // A deposit still at a courier deposit address is not the bridge's yet: found by its party, not in
    // the public feed — unless it is stuck there, which the bridge's page must not hide.
    (a.kind !== 'address' || party !== undefined || a.stuck === true) &&
    (!filter.chain || a.from.chain === filter.chain || a.to.chain === filter.chain) &&
    (!symbol || a.asset?.symbol === symbol) &&
    (!filter.state || a.state === filter.state) &&
    (!filter.attention || a.state === 'action_needed' || a.stuck === true) &&
    (!party || hasParty(a, party, filter.role)),
  );
  const after = cursor ? decodeCursor(cursor) : undefined;
  const start = after ? matching.findIndex((a) => newestFirst(after as Activity, a) < 0) : 0;
  const items = start < 0 ? [] : matching.slice(start, start + limit);
  const more = start >= 0 && start + limit < matching.length;
  return { items, cursor: more ? encodeCursor(items.at(-1)!) : null };
}

// --- the summary ------------------------------------------------------------------

export const DAY = 24 * 3600;

/** The windows a page asks about, by name, in seconds; `all` has no start. */
export const PERIODS = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, all: null } as const;
export type Period = keyof typeof PERIODS;

type Duration = { median: number; p90: number } | null;
type Amounts = { symbol: string; amount: string }[];

/**
 * Which side of the bridge a registry id names: an Antelope chain, or one
 * outside that backs what Antelope holds (EVM, Sui, NEAR); null for one this
 * build does not know.
 */
export type ChainKind = (chain: string | null) => 'antelope' | 'outside' | null;

/** Nearest-rank percentiles of how long delivered transfers took; null with none. */
function duration(items: Activity[]): Duration {
  const took = items
    .filter((a) => a.state === 'delivered' && a.finishedAt !== null)
    .map((a) => a.finishedAt! - a.startedAt)
    .sort((x, y) => x - y);
  if (!took.length) return null;
  const rank = (p: number) => took[Math.max(0, Math.ceil(p * took.length) - 1)];
  return { median: rank(0.5), p90: rank(0.9) };
}

/** Sums by asset, keyed by symbol and precision so two precisions of one symbol never add up. */
class Totals {
  private sums = new Map<string, { symbol: string; precision: number; units: bigint }>();

  add(a: Activity): void {
    const units = unitsOf(a);
    if (units === null) return;
    const k = `${a.asset!.symbol}|${a.asset!.precision}`;
    const s = this.sums.get(k) ?? { symbol: a.asset!.symbol, precision: a.asset!.precision, units: 0n };
    s.units += units;
    this.sums.set(k, s);
  }

  list(): Amounts {
    return [...this.sums.values()]
      .sort((x, y) => x.symbol.localeCompare(y.symbol))
      .map((s) => ({ symbol: s.symbol, amount: decimalAmount(s.units, s.precision) }));
  }
}

/**
 * What a transfer moved, in canonical units. A returned one moved nothing:
 * the money is back where it started, so it counts as a transfer and adds no
 * volume.
 */
function unitsOf(a: Activity): bigint | null {
  if (a.state === 'returned' || a.asset === null || a.amount === null) return null;
  return decimalUnits(a.amount, a.asset.precision);
}

const dayOf = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

export function summary(all: Activity[], period: Period, now: number, kind: ChainKind) {
  const span = PERIODS[period];
  const since = span === null ? null : now - span;
  const items = since === null ? all : all.filter((a) => a.startedAt >= since);

  const byState = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<ActivityState, number>;
  for (const a of items) byState[a.state]++;

  // In and out of Antelope, per asset. A transfer between two Antelope chains,
  // or between two outside ones, is neither: it is counted, and moves no total.
  const assets = new Map<string, { symbol: string; precision: number; transfers: number; to: bigint; from: bigint }>();
  for (const a of items) {
    if (!a.asset) continue;
    const k = `${a.asset.symbol}|${a.asset.precision}`;
    const s = assets.get(k) ?? { ...a.asset, transfers: 0, to: 0n, from: 0n };
    s.transfers++;
    const units = unitsOf(a) ?? 0n;
    const [src, dst] = [kind(a.from.chain), kind(a.to.chain)];
    if (src === 'outside' && dst === 'antelope') s.to += units;
    if (src === 'antelope' && dst === 'outside') s.from += units;
    assets.set(k, s);
  }

  const routes = new Map<string, { from: string; to: string; items: Activity[]; totals: Totals }>();
  for (const a of items) {
    const from = a.from.chain ?? 'unknown';
    const to = a.to.chain ?? 'unknown';
    const r = routes.get(`${from}>${to}`) ?? { from, to, items: [], totals: new Totals() };
    r.items.push(a);
    r.totals.add(a);
    routes.set(`${from}>${to}`, r);
  }

  // Every UTC day of the window, those with nothing on them too: a chart's axis.
  const days = new Map<string, { transfers: number; totals: Totals }>();
  const first = since ?? Math.min(now, items.at(-1)?.startedAt ?? now); // newest first: the last is the oldest
  for (let t = Date.parse(`${dayOf(first)}T00:00:00Z`) / 1000; t <= now; t += DAY) {
    days.set(dayOf(t), { transfers: 0, totals: new Totals() });
  }
  for (const a of items) {
    const d = days.get(dayOf(a.startedAt));
    if (!d) continue; // started after `now`: a clock a second ahead of ours
    d.transfers++;
    d.totals.add(a);
  }

  return {
    period,
    since,
    transfers: items.length,
    wallets: new Set(items.map((a) => a.from.address?.toLowerCase()).filter((x) => x)).size,
    byState,
    duration: duration(items),
    assets: [...assets.values()]
      .sort((x, y) => x.symbol.localeCompare(y.symbol))
      .map((s) => ({
        symbol: s.symbol,
        precision: s.precision,
        transfers: s.transfers,
        toAntelope: decimalAmount(s.to, s.precision),
        fromAntelope: decimalAmount(s.from, s.precision),
        net: decimalAmount(s.to - s.from, s.precision),
      })),
    routes: [...routes.values()]
      .sort((x, y) => y.items.length - x.items.length || `${x.from}>${x.to}`.localeCompare(`${y.from}>${y.to}`))
      .map((r) => ({
        from: r.from,
        to: r.to,
        transfers: r.items.length,
        duration: duration(r.items),
        amounts: r.totals.list(),
      })),
    daily: [...days.entries()].map(([day, d]) => ({ day, transfers: d.transfers, amounts: d.totals.list() })),
  };
}

export type ActivitySummary = ReturnType<typeof summary>;
