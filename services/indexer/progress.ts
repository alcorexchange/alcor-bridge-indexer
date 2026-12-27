/**
 * How far a crossing has got, as a person wants to see it: what is happening,
 * a percentage, and how long until the bridge's own part is done.
 *
 * Counted where the chain gives something to count — an Ethereum deposit on the
 * fast path is so many confirmations of the route's `min_confirmations` — and
 * estimated from the measured timings (`src/chains/eta.ts`) where it does not:
 * WAX producers confirming a block, Ethereum finalizing one. `exact` says which.
 *
 * `etaSeconds` covers only what the bridge does by itself. A step that waits on
 * a person — releasing a withdrawal on Ethereum, which the user pays for — has
 * `waitingOn: 'user'` and no ETA: the bridge cannot know when they will.
 */

import type { Eta } from '../../src/chains/eta.ts';
import { fastVerdict, type RouteLimits } from './fast.ts';
import type { TransferRow } from './db.ts';
import type { Hold } from './holds.ts';

export type Progress = {
  /** What is happening now, in words. */
  stage: string;
  /** 0–100. */
  percent: number;
  /** Seconds until the bridge's own part is done; null when finished or waiting on a person. */
  etaSeconds: number | null;
  /** Counted from the chain (true) or estimated from measured timings (false). */
  exact: boolean;
  /**
   * Who the next step waits on; null when there is no next step. `price`: a
   * swap whose best route pays under its least, waiting for a better one until
   * its deadline (activity.ts).
   */
  waitingOn: 'bridge' | 'user' | 'price' | null;
  /**
   * Stopped until someone on the bridge's side looks: a deposit held for
   * review, a route over its cap, withdrawals paused, a courier out of gas, a
   * way back that failed too. Absent while it moves, or waits on the clock.
   */
  stuck?: true;
};

/** What a row's progress is read against. */
export type ProgressContext = {
  now: number;
  /** The newest block the follower has seen on an EVM domain; undefined where none follows it. */
  evmHead: (domain: string) => number | undefined;
  route: (token: string | null, domain: string | null) => RouteLimits | undefined;
  chainName: (domain: string | null) => string;
  /** A relayer proves the chain's deposits on Telos against heads it puts in (Antelope, Sui, NEAR, TON), no confirmations to count. */
  relayerProves: (domain: string | null) => boolean;
  /** A relayer pays the chain's withdrawals (Antelope); elsewhere the recipient claims them, or the courier for a fee. */
  relayerDelivers: (domain: string | null) => boolean;
  depositEta: (domain: string) => Eta | null;
  withdrawalEta: (domain: string) => Eta | null;
  /** What stops this row, if anything does (see `holds.ts`). */
  hold: (row: TransferRow) => Hold | null;
};

/** An Ethereum block, and what a push to Telos takes once a proof exists. */
const BLOCK_SECONDS = 12;
const PUSH_SECONDS = 5;

const done = (stage: string): Progress => ({ stage, percent: 100, etaSeconds: null, exact: true, waitingOn: null });

/** An estimate moves in steps this big: it is not more precise than that, and each step is an event. */
const ESTIMATE_STEP = 5;

/**
 * A step estimated from the time it usually takes: how much of it has passed,
 * held under `cap` so an estimate never claims to be finished, and a few
 * seconds left rather than none once it runs over.
 */
function byTime(stage: string, since: number, eta: Eta, now: number, cap = 95): Progress {
  const elapsed = Math.max(0, now - since);
  const percent = Math.min(cap, (elapsed / eta.seconds) * cap);
  return {
    stage,
    percent: Math.floor(percent / ESTIMATE_STEP) * ESTIMATE_STEP,
    etaSeconds: Math.max(PUSH_SECONDS, eta.seconds - elapsed),
    exact: false,
    waitingOn: 'bridge',
  };
}

export function transferProgress(row: TransferRow, ctx: ProgressContext): Progress {
  const chain = ctx.chainName(row.domain);
  const progress = row.direction === 'deposit' ? depositProgress(row, chain, ctx) : withdrawalProgress(row, chain, ctx);
  // A stopped step keeps how far it got, and says what it waits on instead of an estimate.
  const hold = ctx.hold(row);
  if (!hold) return progress;
  return {
    stage: hold.stage,
    percent: progress.percent,
    etaSeconds: hold.until === null ? null : Math.max(0, hold.until - ctx.now),
    exact: false,
    waitingOn: 'bridge',
    ...(hold.stuck ? { stuck: true } : {}),
  };
}

/**
 * A crossing waiting on the bridge this many times past its usual time, and
 * never under fifteen minutes, is an incident rather than a slow chain.
 * Withdrawals to XPR sat ten hours on 2026-10-18 behind a relayer out of RAM,
 * every one of them still reading "any moment".
 */
export const LATE_FACTOR = 3;
export const LATE_MIN_SECONDS = 900;

/**
 * How long a crossing has waited on the bridge, once that is past its bar;
 * null while it is not. A hold already says what it waits on, a step waiting
 * on the user is theirs, and an expired withdrawal runs on its deadline's
 * clock rather than its burn's.
 */
export function lateFor(row: TransferRow, ctx: ProgressContext): number | null {
  if (row.status === 'expired' || ctx.hold(row)) return null;
  if (transferProgress(row, ctx).waitingOn !== 'bridge') return null;
  const domain = row.domain ?? '';
  const eta = row.direction === 'deposit' ? ctx.depositEta(domain) : ctx.withdrawalEta(domain);
  const waited = ctx.now - row.src_time;
  return waited > Math.max(LATE_MIN_SECONDS, LATE_FACTOR * (eta?.seconds ?? 0)) ? waited : null;
}

function depositProgress(row: TransferRow, chain: string, ctx: ProgressContext): Progress {
  switch (row.status) {
    case 'credited': return done('Arrived on Telos');
    case 'forwarded': return done('Delivered on Telos');
    case 'seized': return done('Returned to its owner by the bridge operator');
    case 'bounced': return done(`Not accepted on Telos — sent back to ${chain}`);
    case 'parked':
      return { stage: 'Arrived on Telos — forwarding it', percent: 97, etaSeconds: PUSH_SECONDS, exact: false, waitingOn: 'bridge' };
  }

  // Seen on its chain, not proved yet. Counted the way the ledger counts it
  // (`fastVerdict`), so this never reads "12 of 12" while the queue says 11.
  const domain = row.domain ?? '';
  const head = ctx.evmHead(domain);
  if (!ctx.relayerProves(row.domain) && head !== undefined && row.src_block > 0) {
    const fast = fastVerdict(ctx.route(row.token, row.domain), BigInt(row.amount ?? 0), head - row.src_block);
    if (fast.offered && fast.left > 0) {
      return {
        stage: `${fast.confirmations} of ${fast.required} confirmations on ${chain}`,
        percent: Math.round((fast.confirmations / fast.required) * 90),
        etaSeconds: fast.left * BLOCK_SECONDS + PUSH_SECONDS,
        exact: true,
        waitingOn: 'bridge',
      };
    }
    if (fast.offered) {
      return { stage: 'Confirmed — verifying it on Telos', percent: 95, etaSeconds: PUSH_SECONDS, exact: true, waitingOn: 'bridge' };
    }
  }

  const eta = ctx.depositEta(domain);
  const stage = ctx.relayerProves(row.domain) ? `Waiting for ${chain} to confirm it` : `Waiting for ${chain} to confirm it for good`;
  return eta
    ? byTime(stage, row.src_time, eta, ctx.now)
    : { stage, percent: 0, etaSeconds: null, exact: false, waitingOn: 'bridge' };
}

function withdrawalProgress(row: TransferRow, chain: string, ctx: ProgressContext): Progress {
  switch (row.status) {
    case 'released': return done(`Arrived on ${chain}`);
    case 'refunded': return done('Not claimed in time — refunded on Telos');
    case 'expired':
      return { stage: 'Not claimed in time — refunding on Telos', percent: 90, etaSeconds: null, exact: false, waitingOn: 'bridge' };
  }

  // A relayer pays an Antelope chain; elsewhere the recipient releases it (review of 2026-11-02: NEAR, TON
  // and Sui withdrawals read "being delivered" while they waited on their owner).
  const domain = row.domain ?? '';
  if (ctx.relayerDelivers(row.domain)) {
    const eta = ctx.withdrawalEta(domain);
    const stage = `Being delivered on ${chain}`;
    return eta
      ? byTime(stage, row.src_time, eta, ctx.now)
      : { stage, percent: 0, etaSeconds: null, exact: false, waitingOn: 'bridge' };
  }
  // A delivery fee signed with the burn is the courier's to collect: it releases
  // the withdrawal, and the owner has nothing to send.
  if (row.status === 'provable' && BigInt(row.fee ?? '0') > 0n) {
    return { stage: `Being delivered on ${chain}`, percent: 75, etaSeconds: null, exact: false, waitingOn: 'bridge' };
  }
  if (row.status === 'provable') {
    return { stage: `Ready to claim on ${chain}`, percent: 50, etaSeconds: null, exact: true, waitingOn: 'user' };
  }
  return { stage: 'Waiting for Telos validators to sign it', percent: 25, etaSeconds: PUSH_SECONDS, exact: false, waitingOn: 'bridge' };
}
