/**
 * What the TON and NEAR proof handlers share: Telos's key registrations, the
 * roots a frozen proof may be moved onto, and the move itself
 * (src/savanna/root.ts).
 */

import { TELOS_HISTORY } from '../../../src/config.ts';
import { rebranch, type Rebranch } from '../../../src/savanna/rebranch.ts';
import { fetchRegistrations, type Registration } from '../../../src/savanna/registrations.ts';
import type { RootCandidate } from '../../../src/savanna/root.ts';
import type { Handover } from '../../../src/savanna/walk.ts';
import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import { frozenSubmitRoot } from '../../../src/savanna/withdrawalProof.ts';
import { inWindow, type Deps } from './deps.ts';

/**
 * Every key Telos ever registered, with its proof of possession, read from
 * history at most every ten minutes: a key new to Telos arrives about once a day.
 */
let registrations: { at: number; list: Promise<Registration[]> } | undefined;
export function registrationsSoon(): Promise<Registration[]> {
  if (registrations && Date.now() - registrations.at < 600_000) return registrations.list;
  const list = fetchRegistrations(TELOS_HISTORY);
  list.catch(() => { registrations = undefined; });
  registrations = { at: Date.now(), list };
  return list;
}

/**
 * Roots to move a proof onto: every policy handover since the generation that signed it (stored for
 * good; the vault trusts each one it walked), and the newest other withdrawals' (any route).
 */
export function rootCandidates(deps: Deps, key: string, signing: number): RootCandidate[] {
  const out: RootCandidate[] = [];
  for (const h of deps.store.handoversAfter(signing - 1, 100)) {
    try {
      out.push({ submitRoot: JSON.parse(h.body).submitRoot, source: 'handover', domain: null });
    } catch {
      // a body that does not parse serves no one
    }
  }
  for (const p of deps.store.recentWithdrawalProofs()) {
    if (p.key === key) continue;
    try {
      const a = JSON.parse(p.body) as WithdrawalArtifact;
      out.push({ submitRoot: a.submitRoot, source: 'withdrawal', domain: String((a.release as any)?.domain ?? '') });
    } catch {
      // as above
    }
  }
  return out;
}

/** The artifact's proof moved onto a root as of `target.block`, from the local leaf window. */
export const moveProof = (deps: Deps, artifact: WithdrawalArtifact) => (target: { mroot: string; block: number }): Rebranch => {
  if (!inWindow(deps, target.block)) throw new Error(`leaves for block ${target.block} are outside the retained window`);
  return rebranch(deps.cfg.savanna, deps.cfg.checkpointDir, deps.savanna.leafStore, artifact, target);
};

/** The stored handovers after `after` and up to `upTo`, as a walk takes them. */
export function storedHandovers(deps: Deps, after: number, upTo = Number.MAX_SAFE_INTEGER): Handover[] {
  const out: Handover[] = [];
  for (const h of deps.store.handoversAfter(after)) {
    if (h.generation > upTo) break;
    try {
      out.push({ generation: h.generation, submitRoot: frozenSubmitRoot(JSON.parse(h.body).submitRoot) });
    } catch {
      // one stored without its claimed block cannot be walked
    }
  }
  return out;
}
