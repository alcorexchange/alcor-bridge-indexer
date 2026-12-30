/**
 * `/health` and `/v1/stats`: whether this instance is following, and every
 * alarm an operator should see, worded for a public page.
 */

import { humanAmount } from '../../../src/units.ts';
import { minimumAlarms } from '../../../src/minimums.ts';
import { POLICY_LAG_ALARM } from '../../../src/status.ts';
import { SETTLEMENT_CHAIN } from '../config.ts';
import type { TransferRow } from '../db.ts';
import { heldByBlock } from '../blocked.ts';
import { assetFor, fastVerdict, routeFor, routeRoom, warmListings } from '../fast.ts';
import { holdOf, isLarge } from '../holds.ts';
import { startOf } from '../hops.ts';
import { lateFor } from '../progress.ts';
import { ramAlarms, type RamRow } from '../ram.ts';
import { clientQuorums, OFFER_AT_SPARE, upkeep, type ClientQuorum, type HeldClient } from '../upkeep.ts';
import { memo } from '../memo.ts';
import { clientState } from '../../../src/sui/client.ts';
import { committeeSoon, ramSoon, status } from './cache.ts';
import { holdContext, progressContext } from './context.ts';
import { ancestryDeadline, type Deps } from './deps.ts';
import { exact, json, type Route } from './http.ts';
import { suiStranded } from './sui.ts';

export const healthRoutes: Route[] = [
  {
    shown: '/health',
    match: (p) => (p === '/health' || p === '/' ? [] : null),
    handle: async ({ deps }) => json(200, await health(deps)),
  },
  { shown: '/v1/stats', operator: true, match: exact('/v1/stats'), handle: ({ deps }) => json(200, stats(deps)) },
];

/** A deposit held this long is an incident rather than a hiccup. */
const HELD_ALARM_SECONDS = 3600;
/** Ten minutes of half-second blocks: a history this far behind its chain's last irreversible block is an alarm. */
const HISTORY_BEHIND_BLOCKS = 1200;

/** How far back a large withdrawal stays on `/health`. */
const LARGE_WINDOW_SECONDS = 86_400;

/**
 * The deposit a hop withdrawal carries on, when `row` is one: money passing
 * through Telos to another chain, not leaving the bridge. Null for a plain withdrawal.
 */
function transitOf(deps: Deps, row: TransferRow): TransferRow | null {
  const hop = deps.store.getHop(row.ref);
  const start = hop ? startOf(deps.store, hop) : null;
  return start ? (deps.store.getTransfer(start) ?? null) : null;
}

/**
 * What `holds.ts` sees, for an operator: held deposits, deposits over a cap,
 * withdrawals waiting on a daily limit, and large withdrawals of the last day
 * (a hop's named as the transit it is).
 * Then whatever is late with no hold to explain it (`lateFor`), whatever the
 * cause: a relayer down or out of RAM says nothing here by itself.
 * Worded like the rows themselves, since this page is public too.
 */
async function holdAlarms(deps: Deps): Promise<string[]> {
  await Promise.all([warmListings(deps.cfg), status(deps).catch(() => undefined)]);
  const ctx = holdContext(deps);
  const shown = (row: TransferRow) => {
    const asset = assetFor(row.token, row.domain);
    const amount = asset && row.amount !== null ? humanAmount(row.amount, asset.precision, asset.symbol) : `${row.amount} units`;
    // By its key, which a page and an alert can link to: `w:441`, `d:1:138`.
    return `${row.key} ${amount} ${row.direction === 'deposit' ? 'from' : 'to'} ${ctx.chainName(row.domain)}`;
  };
  const clock = (t: number) => new Date(t * 1000).toISOString().slice(11, 16) + ' UTC';

  const alarms: string[] = [];
  const list = (direction: 'deposit' | 'withdrawal', statuses: string[]) =>
    statuses.flatMap((status) => deps.store.listTransfers({ direction, status, limit: 500 }));

  const parked = list('deposit', ['parked']).filter(
    (r) => holdOf(r, ctx)?.flag === 'held' && ctx.now - (r.dst_time ?? r.src_time) >= HELD_ALARM_SECONDS,
  );
  // A deposit a block holds waits for the owner, not for the relayer (blocked.ts).
  // Unread, every held deposit stays in the alarm: a false alarm, not a silent one.
  const blocked = parked.length
    ? await heldByBlock(deps.cfg, parked.map((r) => r.domain ?? '')).catch(() => new Set<string>())
    : new Set<string>();
  const held = parked.filter((r) => !blocked.has(r.key));
  if (held.length) {
    alarms.push(`${held.length} deposit(s) held on Telos over an hour: ${held.slice(0, 5).map(shown).join(', ')}`);
  }

  for (const r of list('deposit', ['seen', 'provable'])) {
    if (holdOf(r, ctx)?.flag === 'over-limit') alarms.push(`deposit ${shown(r)} is over its route's cap and will not be credited`);
  }

  for (const r of list('withdrawal', ['burned', 'provable'])) {
    const hold = holdOf(r, ctx);
    // Waiting for gas its fee covers is the courier doing its job; short of gas itself is ours to fix.
    if (hold?.flag === 'delivery-delayed') alarms.push(`withdrawal ${shown(r)}: the courier's operator cannot pay its gas`);
    if (hold?.flag !== 'daily-limit') continue;
    alarms.push(`withdrawal ${shown(r)} waits for the daily limit` + (hold.until ? ` until about ${clock(hold.until)}` : ''));
  }

  const since = ctx.now - LARGE_WINDOW_SECONDS;
  for (const r of list('withdrawal', ['burned', 'provable', 'released'])) {
    if (r.src_time < since) continue;
    const route = routeRoom(r.token, r.domain);
    if (!isLarge(r, route)) continue;
    const share = Number((BigInt(r.amount!) * 100n) / route!.maxWithdrawal);
    const cap = `${share}% of the per-withdrawal maximum to ${ctx.chainName(r.domain)}`;
    const transit = transitOf(deps, r);
    alarms.push(
      transit
        ? `large transit ${transit.key} from ${ctx.chainName(transit.domain)} → ${shown(r)} at ${clock(r.src_time)}: ${cap}`
        : `large withdrawal ${shown(r)} at ${clock(r.src_time)}: ${cap}`,
    );
  }

  const progress = progressContext(deps);
  const late = [
    ...list('deposit', ['seen', 'provable', 'parked']),
    ...list('withdrawal', ['burned', 'provable']),
  ].flatMap((r) => {
    const waited = lateFor(r, progress);
    return waited === null ? [] : [{ r, waited }];
  });
  if (late.length) {
    const hours = (s: number) => `${(s / 3600).toFixed(1)}h`;
    alarms.push(
      `${late.length} crossing(s) waiting on the bridge far past their usual time: ` +
        late.slice(0, 5).map(({ r, waited }) => `${r.direction} ${shown(r)} (${hours(waited)})`).join(', '),
    );
  }
  return alarms;
}

/** How each chain's Telos client is advanced: one handover moves it as far as that handover. */
const ADVANCE = {
  evm: 'advancePolicy, which anyone may send (the bridge page offers it)',
  ton: 'contracts/ton/scripts/advance-policy.ts',
  sui: 'scripts/sui-advance-policy.ts',
  near: 'scripts/near-advance-policy.ts',
} as const;

/**
 * A light client's held seats against its threshold, as an alarm: none while
 * more than OFFER_AT_SPARE of their weight is to spare.
 */
export function quorumAlarm(
  name: string, held: number, active: number, q: { threshold: number; present: number; spare: number }, how: string,
): string | null {
  if (q.spare > OFFER_AT_SPARE) return null;
  const where = `${name} Telos client holds generation ${held}, Telos is on ${active}: ` +
    `${q.present} of its seats' weight still finalizes, the threshold is ${q.threshold}`;
  return q.spare <= 0
    ? `${where} — a claim there must walk a handover first; advance it now: ${how}`
    : `${where} — ${q.spare} to spare; advance it before it runs out: ${how}`;
}

/** A client no walk of the stored handovers takes to Telos's policy, as an alarm. */
export const strandedAlarm = (name: string, held: number, why: string): string =>
  `${name} Telos client holds generation ${held} and cannot be walked to Telos's policy, so a withdrawal there may not settle: ${why}`;

/** The TON, Sui and NEAR clients' quorums, and the Sui client out of reach, read at most once a minute. */
let quorumsMemo: (() => Promise<{ quorums: ClientQuorum[]; stranded: string[] }>) | undefined;
function clientQuorumsSoon(deps: Deps): Promise<{ quorums: ClientQuorum[]; stranded: string[] }> {
  quorumsMemo ??= memo(60_000, async () => {
    const held: HeldClient[] = [];
    const stranded: string[] = [];
    for (const s of (await status(deps)).sources as any[]) {
      // NEAR and TON report the client inside their vault; Sui's is an object of its own.
      if ((s.kind === 'ton' || s.kind === 'near') && s.telosClient) {
        held.push({ chain: s.kind, name: s.name, held: Number(s.telosClient.generation), threshold: Number(s.telosClient.threshold) });
      } else if (s.kind === 'sui' && s.contracts?.telosClient) {
        const graphql = deps.cfg.sui?.find((x) => x.chain.id === s.id)?.graphql;
        if (!graphql) continue;
        const c = await clientState(graphql, s.contracts.telosClient);
        held.push({ chain: 'sui', name: s.name, held: c.generation, threshold: Number(c.threshold) });
        // Sui learns a key only from a handover: seats to spare do not say its certificates still verify.
        const why = await suiStranded(deps, graphql, c);
        if (why) stranded.push(strandedAlarm(s.name, c.generation, why));
      }
    }
    return { quorums: await clientQuorums(deps.cfg, deps.store, held), stranded };
  });
  return quorumsMemo();
}

async function health(deps: Deps) {
  const { cfg, savanna, store } = deps;
  const s = savanna.snapshot();
  const alarms: string[] = [];
  const now = Math.floor(Date.now() / 1000);

  const behind = s.head > 0 ? s.head - s.at : 0;
  const lagSeconds = (behind * cfg.savanna.blockIntervalMs) / 1000;
  if (lagSeconds > 300) alarms.push(`tree is ${behind} blocks behind (${Math.round(lagSeconds)}s)`);
  if (s.mismatches > 0) alarms.push(`${s.mismatches} root(s) the chain disagreed with`);

  const unfrozen = store.unfrozenWithdrawals();
  if (unfrozen.length) alarms.push(`${unfrozen.length} burned withdrawal(s) with no stored proof`);

  // A follower that cannot advance, which is not the same as one that is behind.
  //
  // This is the alarm that was missing. BSC testnet sat on one 2000-block range
  // for 44 hours because its logs had been pruned out from under the saved
  // position, retrying it every poll and losing ground the whole time — and the
  // only trace was a `lastError` string nobody watches. Ten minutes is far longer
  // than any honest scan step and far shorter than a retention window, so an
  // alarm here is still actionable: move the position forward while the gap is
  // small enough that some endpoint still serves it.
  const stallSeconds = 600;
  for (const f of deps.evms) {
    const stuckFor = now - f.state.atMovedAt;
    if (f.state.at >= f.state.head || stuckFor < stallSeconds) continue;
    alarms.push(
      `${f.id} has not advanced in ${Math.round(stuckFor / 60)} min at block ${f.state.at}, ` +
        `${f.state.head - f.state.at} behind the head` +
        (f.state.lastError ? ` — ${f.state.lastError}` : ''),
    );
  }

  // Our own history of a chain, stopped or behind: swaps there show nothing new,
  // and a gap past the node's retention is filled by hand. Irreversible blocks
  // only, so a few minutes behind the head is normal on WAX and XPR.
  for (const h of deps.histories) {
    const stuckFor = now - h.state.atMovedAt;
    if (stuckFor < stallSeconds && h.state.lib - h.state.at < HISTORY_BEHIND_BLOCKS) continue;
    alarms.push(
      `history of ${h.chain} is at block ${h.state.at}, ${h.state.lib - h.state.at} behind its last irreversible, ` +
        `not advanced in ${Math.round(stuckFor / 60)} min` + (h.state.lastError ? ` — ${h.state.lastError}` : ''),
    );
  }

  // The tightest deadline in the system, and the one nothing else reports: a
  // beacon deposit's finalized proof stops fitting in one transaction
  // (`ancestryDeadline`). A deposit still unfrozen at three quarters of that is
  // an incident, because the thing that would freeze it is this process. Every
  // other chain has no such clock, and alarming on it was a false alarm.
  for (const d of store.listTransfers({ direction: 'deposit', status: 'seen', limit: 100 })) {
    const deadline = ancestryDeadline(cfg, d);
    if (deadline === undefined || now - d.src_time < (deadline - d.src_time) * 0.75) continue;

    // Only where the finalized proof is the ONLY proof. The fast path's ancestry
    // is `min_confirmations` headers whatever the block's age, so on a route that
    // accepts unfinalized proofs nothing has expired — and an alarm saying
    // otherwise, beside a queue offering the deposit as ready, is a page that
    // argues with itself.
    const route = d.token ? await routeFor(cfg, d.token, String(d.domain)).catch(() => undefined) : undefined;
    if (fastVerdict(route, BigInt(d.amount ?? 0), 0).offered) continue;

    const age = now - d.src_time;
    const left = Math.max(0, deadline - now);
    alarms.push(
      left > 0
        ? `deposit #${d.ref} has been unproved for ${(age / 3600).toFixed(1)}h — ` +
          `${(left / 3600).toFixed(1)}h before its proof no longer fits in one transaction`
        : `deposit #${d.ref} is ${(age / 3600).toFixed(1)}h old and its route takes finalized ` +
          `proofs only, so it can no longer be proved in one transaction`,
    );
  }

  // The one rotation that cannot skip: a committee is only provable by the one
  // before it, so two periods behind is an incident and not a metric.
  let committee: unknown = null;
  try {
    const c = await committeeSoon(deps);
    committee = c;
    if (c.lagPeriods > 1) {
      alarms.push(`sync committee is ${c.lagPeriods} periods behind — deposits will start failing`);
    }
  } catch (err) {
    committee = { error: (err as Error).message };
  }

  // A Telos light client whose held seats near the end of their quorum: the
  // finalizers who left took their weight with them. Said while there is still
  // weight to spare, so its policy is advanced before a claim has to walk it;
  // a lag alone is never a reason. Without a reading of the quorum, the
  // generation count.
  try {
    for (const c of (await upkeep(cfg, store)).chains) {
      if (!c.policy) continue;
      const q = c.policy.quorum;
      const said = q
        ? quorumAlarm(c.name, c.policy.held, c.policy.active, q, ADVANCE.evm)
        : c.policy.lag >= POLICY_LAG_ALARM ? `${c.chain} light client holds generation ${c.policy.held}, Telos is on ${c.policy.active}` : null;
      if (said) alarms.push(said);
      if (c.policy.blocked) alarms.push(`${c.chain}: ${c.policy.blocked}`);
    }
    const { quorums, stranded } = await clientQuorumsSoon(deps);
    alarms.push(...stranded);
    for (const c of quorums) {
      if (c.error) alarms.push(`${c.name} Telos client: its quorum cannot be told: ${c.error}`);
      const said = c.quorum && quorumAlarm(c.name, c.held, c.active, c.quorum, ADVANCE[c.chain as keyof typeof ADVANCE] ?? 'advance its policy');
      if (said) alarms.push(said);
    }
  } catch (err) {
    alarms.push(`upkeep: ${(err as Error).message}`);
  }

  // Crossings something stopped, and withdrawals large enough to look at.
  try {
    alarms.push(...(await holdAlarms(deps)));
  } catch (err) {
    alarms.push(`holds: ${(err as Error).message}`);
  }

  // Floors out of the order a deposit address relies on (minimums.ts).
  try {
    alarms.push(...minimumAlarms((await status(deps)).sources as any[]));
  } catch (err) {
    alarms.push(`minimums: ${(err as Error).message}`);
  }

  // RAM the bridge's own rows are paid from. Out of it, every route stops.
  let ram: RamRow[] | { error: string };
  try {
    ram = await ramSoon(deps);
    alarms.push(...ramAlarms(ram));
  } catch (err) {
    ram = { error: (err as Error).message };
    alarms.push(`ram: ${(err as Error).message}`);
  }

  return {
    instance: cfg.instance,
    status: alarms.length ? 'degraded' : s.caughtUp ? 'following' : 'catching-up',
    // The discoverable entry point. The route list at the bare root is not
    // reachable through the proxy, which only forwards the prefix.
    docs: `${cfg.basePath}/docs`,
    uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
    alarms,
    savanna: {
      chain: SETTLEMENT_CHAIN,
      at: s.at,
      head: s.head,
      behind,
      behindSeconds: Math.round(lagSeconds),
      caughtUp: s.caughtUp,
      leaves: s.leaves,
      frozen: s.frozen,
      mismatches: s.mismatches,
      window: { from: s.windowFrom, blocks: s.windowBlocks, target: s.windowTarget, bytes: s.bytes },
      lastError: s.lastError,
    },
    // One entry per source chain, this instance's own first.
    sources: deps.evms.map((f) => ({
      chain: f.id,
      at: f.state.at,
      head: f.state.head,
      behind: f.state.head - f.state.at,
      caughtUp: f.state.caughtUp,
      seenThisRun: { deposits: f.state.deposits, frozen: f.state.frozen, headRaces: f.state.headRaces },
      wiring: f.state.wiring.length ? f.state.wiring : 'as configured',
      lastError: f.state.lastError,
    })),
    histories: deps.histories.map((h) => ({
      chain: h.chain,
      at: h.state.at,
      lib: h.state.lib,
      behind: h.state.lib - h.state.at,
      lastError: h.state.lastError,
    })),
    // From storage, not from this run's counters. A restart resumes from the
    // saved scan position and sees nothing again, and a health page that then
    // reports "0 trusted roots" is worse than one that reports nothing.
    trustedRoots: store.rootCount(),
    committee,
    ram,
    transfers: deps.store.countsByStatus(),
    storage: {
      proofs: deps.store.proofStats(),
      committees: deps.store.committeeStats(),
      leafBytes: s.bytes,
    },
    incidents: deps.store.recentIncidents(10),
  };
}

function stats(deps: Deps) {
  return {
    instance: deps.cfg.instance,
    byStatus: deps.store.countsByStatus(),
    proofs: deps.store.proofStats(),
    committees: deps.store.committeeStats(),
    trustedRoots: deps.store.rootCount(),
  };
}
