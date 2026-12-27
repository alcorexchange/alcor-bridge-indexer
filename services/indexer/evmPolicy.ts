/**
 * An EVM `TelosLightClient` as the walk planner sees it (src/savanna/walk.ts),
 * and the transactions that move it.
 *
 * The client checks a certificate by the seats of the generation it holds, so a
 * lag alone asks for nothing. When a certificate does not verify — its signers
 * no longer carry the held seats' threshold, as w:2040 on Ethereum (2026-11-25:
 * fifteen of twenty-one signed, one of them seated nowhere in generation 201) —
 * the client jumps: `installPolicy` takes any newer generation whose digest a
 * verified certificate recorded, so one handover's `submitRoot` and its
 * `installPolicy` move it as far as that handover, never one generation at a
 * time.
 */

import { selector } from '../../src/evm/exec.ts';
import { decodePolicy } from '../../src/savanna/policyDiff.ts';
import { signersCarry } from '../../src/savanna/root.ts';
import { knowsKey } from '../../src/savanna/registrations.ts';
import { planWalk, unknownTo, type Handover, type Held } from '../../src/savanna/walk.ts';
import { frozenSubmitRoot, SUBMIT_ROOT_SIG, type SubmitRootArgs } from '../../src/savanna/withdrawalProof.ts';
import type { Source } from './config.ts';
import type { Store } from './db.ts';
import { lightClientExec } from './finalizerKeys.ts';

/** `submitRoot` of a handover certificate, which checks two quorums: 1,971,181 on mainnet, generation 152. */
export const HANDOVER_SUBMIT_GAS = 2_200_000;
/** `installPolicy` of 21 finalizers: 358k, measured. */
export const INSTALL_POLICY_GAS = 400_000;

export type PolicyStep = {
  /** The generation this step installs. */
  generation: number;
  /** The Telos block where it became pending. */
  telosBlock: number;
  /** Send first. Records the successor's digest from a certificate both generations signed. */
  submitRoot: { to: string; signature: string; args: SubmitRootArgs; gas: number };
  /** Send second. The packed policy, accepted because its sha256 matches what `submitRoot` recorded. */
  installPolicy: { to: string; signature: 'installPolicy(bytes)'; args: [string]; gas: number };
};

/** A stored handover as the two transactions that install its policy on `lightClient`. */
export function policyStep(lightClient: string, h: Handover & { telosBlock: number }): PolicyStep {
  return {
    generation: h.generation,
    telosBlock: h.telosBlock,
    submitRoot: { to: lightClient, signature: SUBMIT_ROOT_SIG, args: h.submitRoot, gas: HANDOVER_SUBMIT_GAS },
    installPolicy: { to: lightClient, signature: 'installPolicy(bytes)', args: [h.submitRoot.pending.policy], gas: INSTALL_POLICY_GAS },
  };
}

/** A generation moves twice a day; a minute keeps a finished jump from being offered for long. */
const GENERATION_MS = 60_000;
const generations = new Map<string, { at: number; generation: Promise<number> }>();
/** Keys a client knows: never forgotten (`pubkeyOf` only grows), so a yes is kept. */
const known = new Set<string>();

/** The generation a client seats, read at most once a minute. */
export function heldGeneration(source: Source): Promise<number> {
  const lightClient = source.chain.lightClient!.toLowerCase();
  const cached = generations.get(lightClient);
  if (cached && Date.now() - cached.at < GENERATION_MS) return cached.generation;
  const generation = lightClientExec(source)
    .rpc('eth_call', [{ to: lightClient, data: selector('policyGeneration()') }, 'latest'])
    .then((word: string) => Number(BigInt(word)));
  generation.catch(() => generations.delete(lightClient));
  generations.set(lightClient, { at: Date.now(), generation });
  return generation;
}

/** The client as the planner sees it, or why it cannot be: the stored policy of its generation is needed for its seats. */
export async function evmHeld(store: Store, source: Source): Promise<Held | string> {
  const lightClient = source.chain.lightClient!.toLowerCase();
  const generation = await heldGeneration(source);
  const stored = store.getPolicy(generation);
  if (!stored) return `the indexer holds no policy of generation ${generation}, the one ${source.chain.name}'s light client seats`;
  const policy = decodePolicy(stored.body);
  const exec = lightClientExec(source);
  return {
    generation,
    carries: async (s) => signersCarry(s, policy),
    knows: async (id) => {
      const key = `${lightClient}:${id}`;
      if (known.has(key)) return true;
      if (!(await knowsKey(exec, lightClient, `0x${id}`))) return false;
      known.add(key);
      return true;
    },
  };
}

/** The stored handovers after `after`, up to `upTo`, with the Telos block of each; one without its pending half installs nothing. */
function handoversBetween(store: Store, after: number, upTo: number): (Handover & { telosBlock: number })[] {
  const out: (Handover & { telosBlock: number })[] = [];
  for (const h of store.handoversAfter(after, 1000)) {
    if (h.generation > upTo) break;
    try {
      const submitRoot = frozenSubmitRoot((JSON.parse(h.body) as { submitRoot: SubmitRootArgs }).submitRoot);
      if (submitRoot.pending.policy !== '0x') out.push({ generation: h.generation, telosBlock: h.block, submitRoot });
    } catch {
      // stored without its pending half
    }
  }
  return out;
}

export type CatchUp = { steps: PolicyStep[]; unavailable: string | null };

/**
 * The jump `target` needs before it verifies on the client: no steps when it
 * verifies as the client stands — every signer a key it knows, their seats
 * carrying its threshold.
 */
export async function evmCatchUp(store: Store, source: Source, target: SubmitRootArgs): Promise<CatchUp> {
  const held = await evmHeld(store, source);
  if (typeof held === 'string') return { steps: [], unavailable: held };
  const verifies = async (h: Held) => (await h.carries(target)) === true && !(await unknownTo(h, target)).length;
  const signing = Number(target.finality.activeGeneration);
  const handovers = handoversBetween(store, held.generation, signing);
  const plan = await planWalk({ held, target, verifies, handovers });
  if (plan.unavailable) return { steps: [], unavailable: plan.unavailable };
  return { steps: stepsOf(source, handovers, plan.walk), unavailable: null };
}

/**
 * The fewest steps from what the client holds to the newest stored handover,
 * up to Telos's `active` generation: maintenance, offered to anyone (upkeep.ts).
 */
export async function evmAdvance(store: Store, source: Source, active: number): Promise<CatchUp> {
  const held = await evmHeld(store, source);
  if (typeof held === 'string') return { steps: [], unavailable: held };
  const handovers = handoversBetween(store, held.generation, active);
  const newest = handovers.at(-1);
  if (!newest) return { steps: [], unavailable: held.generation < active ? `no handover stored after generation ${held.generation}` : null };
  const plan = await planWalk({
    held,
    target: newest.submitRoot,
    upTo: newest.generation,
    verifies: async (h) => h.generation >= newest.generation,
    handovers,
  });
  // Short of the newest, the steps found still move it: offered with the reason it stops there.
  return { steps: stepsOf(source, handovers, plan.walk), unavailable: plan.unavailable };
}

function stepsOf(source: Source, handovers: (Handover & { telosBlock: number })[], walk: Handover[]): PolicyStep[] {
  const block = new Map(handovers.map((h) => [h.generation, h.telosBlock]));
  return walk.map((h) => policyStep(source.chain.lightClient!, { ...h, telosBlock: block.get(h.generation)! }));
}
