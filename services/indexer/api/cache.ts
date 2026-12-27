/**
 * The reads shared between requests: each one is slow, read by many pages, and
 * changes far slower than it is asked for, so one answer serves everyone for a
 * while. How long is written next to each.
 */

import { EVM_CHAINS } from '../../../src/chains/evm.ts';
import { antelopeById } from '../../../src/chains/antelope.ts';
import { nearById } from '../../../src/chains/near.ts';
import { suiById } from '../../../src/chains/sui.ts';
import { tonById } from '../../../src/chains/ton.ts';
import { BeaconClient } from '../../../src/evm/beacon.ts';
import { antelopeRpc } from '../../../src/net/antelope.ts';
import { committeeStatus } from '../../../src/status.ts';
import { activities, newestFirst, stamped, summary, waitingActivities, type Activity, type ActivitySummary, type ChainKind, type Period } from '../activity.ts';
import { chainsStatus } from '../chains.ts';
import { SETTLEMENT_CHAIN } from '../config.ts';
import { routesBetween } from '../hops.ts';
import { memo } from '../memo.ts';
import { ramReport, type RamRow } from '../ram.ts';
import { reserves, type Reserve } from '../reserves.ts';
import { activityContext, rememberOutflows } from './context.ts';
import type { Deps } from './deps.ts';

/** RAM moves by a few hundred bytes a crossing; a minute between reads misses nothing. */
let ramMemo: (() => Promise<RamRow[]>) | undefined;

export function ramSoon(deps: Deps): Promise<RamRow[]> {
  ramMemo ??= memo(60_000, () => ramReport(deps.cfg));
  return ramMemo();
}

/**
 * Committee status is two network calls and both `/health` and `/v1/pending`
 * are polled, so the answer is held for a minute — far shorter than the 27
 * hours a rotation takes, so nothing is missed by not asking again.
 */
let committeeMemo: (() => ReturnType<typeof committeeStatus>) | undefined;

export function committeeSoon(deps: Deps): ReturnType<typeof committeeStatus> {
  committeeMemo ??= memo(60_000, () => committeeStatus(deps.cfg.savanna, new BeaconClient(deps.cfg.beaconUrls[0])));
  return committeeMemo();
}

/** The feed as it stood after one event: what a stream starts from before the events since. */
export type Feed = { items: Activity[]; lastEventId: number };

/**
 * Every transfer, hops folded into one, shared for fifteen seconds: the feed is
 * public and every page view asks for it, while a crossing takes minutes.
 *
 * Folding it is the costliest read the API has, and synchronous — while it
 * runs nobody else is answered — so it is made here and nowhere else. The event
 * it stands after is read in the same tick, so a stream that starts from it and
 * goes on with the events after that one misses nothing.
 */
const feedMemos = new WeakMap<Deps['store'], () => Promise<Feed>>();
export function feedSoon(deps: Deps): Promise<Feed> {
  let m = feedMemos.get(deps.store);
  if (!m) {
    m = memo(15_000, async () => {
      const lastEventId = deps.store.lastEventId();
      return { items: stamped(deps.store, activities(deps.store, activityContext(deps))), lastEventId };
    });
    feedMemos.set(deps.store, m);
  }
  return m();
}

export async function activitySoon(deps: Deps): Promise<Activity[]> {
  return (await feedSoon(deps)).items;
}

/**
 * The feed as a page lists it: every transfer, and what waits at the courier's
 * deposit addresses, read now — it changes every few seconds, and there are few.
 */
export async function listedSoon(deps: Deps): Promise<Activity[]> {
  const transfers = await activitySoon(deps);
  const waiting = stamped(deps.store, waitingActivities(deps.store, activityContext(deps)));
  return waiting.length ? [...waiting, ...transfers].sort(newestFirst) : transfers;
}

/** The summary of one period, over the shared feed, for half a minute. */
const summaryMemos = new Map<Period, () => Promise<ActivitySummary>>();
export function summarySoon(deps: Deps, period: Period) {
  let m = summaryMemos.get(period);
  if (!m) {
    m = memo(30_000, async () => summary(await activitySoon(deps), period, Math.floor(Date.now() / 1000), chainKind));
    summaryMemos.set(period, m);
  }
  return m();
}

/**
 * Issued on Telos against locked over there, off one `/v1/chains` read: its
 * supplies are read with the ledger, before the vaults, so the two sides are
 * one moment apart by seconds, not by the minutes that read is cached for.
 */
export async function reservesSoon(deps: Deps): Promise<{ asOf: number; assets: Reserve[] }> {
  const read = await status(deps);
  const issued = read.settlement.issued;
  return { asOf: read.asOf, assets: reserves(read.sources as any[], (symbol) => issued[symbol] ?? null) };
}

/** The settlement chain and the Antelope registry's chains are Antelope; the EVM, Sui, NEAR and TON registries' are outside. */
export const chainKind: ChainKind = (chain) => {
  if (chain === null) return null;
  if (Object.values(EVM_CHAINS).some((c) => c.id === chain) || suiById(chain) || nearById(chain) || tonById(chain)) return 'outside';
  return chain === SETTLEMENT_CHAIN || antelopeById(chain) ? 'antelope' : null;
};

/**
 * `/v1/chains`, shared for a minute.
 *
 * Each computation reads every vault on its own chain — balances, limits, the
 * asset's flags, the pause bits, the head — and some of those chains are read
 * through a paid endpoint. Uncached, every visitor's page load was a dozen
 * billed calls; shared, the cost is fixed whatever the traffic. Every API
 * request asks for it (the holds of waiting withdrawals read the vaults' daily
 * limits from it), and `close` asks every three seconds, so the lifetime here
 * is how often it is computed at all: fifteen seconds was 400k calls a day.
 * Nothing here decides how fast a crossing goes: it is the page's view of the
 * routes, and a limit or a balance moves on a crossing, minutes apart.
 */
let statusMemo: (() => Promise<Awaited<ReturnType<typeof chainsStatus>>>) | undefined;
export function status(deps: Deps) {
  statusMemo ??= memo(
    ({ sources, settlement }) => (allRead(sources as any[], settlement.issued) ? STATUS_MS : RETRY_PARTIAL_MS),
    async () => {
      const read = await chainsStatus(deps.cfg, { ...deps.savanna.state }, deps.keepers);
      rememberOutflows(read.sources as any[]);
      return read;
    },
    { staleMs: STALE_MS },
  );
  return statusMemo();
}

/** How long a complete `/v1/chains` is kept. */
const STATUS_MS = 60_000;

/**
 * How long a read with a chain missing is kept. A DNS lookup that stalls for
 * five seconds fails every endpoint at once; the next read usually succeeds.
 * Not shorter: one chain down for an hour would otherwise re-read every other
 * chain's vaults every few seconds of it.
 */
const RETRY_PARTIAL_MS = 15_000;

/**
 * How long past its time `/v1/chains` (and the routes read off it) is still
 * answered at once while the next read runs: re-reading every chain takes
 * seconds, and no request should wait them out. Past this, requests wait.
 */
const STALE_MS = 2 * 60_000;

/** Whether every chain, every vault and every supply on Telos in `/v1/chains` answered. */
const allRead = (sources: { error?: string; routes?: { outflowError?: string }[] }[], issued: Record<string, string | null>): boolean =>
  sources.every((s) => !s.error && (s.routes ?? []).every((r) => !r.outflowError)) &&
  Object.values(issued).every((supply) => supply !== null);

/**
 * Every pair of chains an asset can cross between, read off `/v1/chains`.
 * As slow to compute as that, and as slow to change, so shared for half a
 * minute; whether the hop account runs code is asked with it.
 */
let routesMemo: (() => Promise<unknown[]>) | undefined;
export function routes(deps: Deps): Promise<unknown[]> {
  routesMemo ??= memo(30_000, async () => {
    const hop = deps.cfg.savanna.accounts.hop;
    const [status_, code] = await Promise.all([
      status(deps),
      hop ? antelopeRpc(deps.cfg.savanna, '/v1/chain/get_code_hash', { account_name: hop }).catch(() => undefined) : undefined,
    ]);
    const deployed = Boolean(code?.code_hash) && !/^0+$/.test(String(code.code_hash));
    return routesBetween(status_.sources as any[], { id: SETTLEMENT_CHAIN, name: deps.cfg.savanna.name }, { account: hop, deployed });
  }, { staleMs: STALE_MS });
  return routesMemo();
}
