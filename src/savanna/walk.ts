/**
 * The policy handovers a lagging Telos light client must walk before a
 * certificate verifies on it: usually none.
 *
 * Every client here (EVM, TON, Sui, NEAR) checks a certificate the same way:
 * every signer is a key it knows (or one the certificate itself teaches), and
 * the signers' seats of the generation it holds reach its threshold. Telos
 * finalizers rotate a few at a time, so a client many generations behind still
 * checks the current policy's certificates: a lag alone asks for nothing.
 *
 * Only when the certificate does not verify is the client walked. Installing a
 * handover's policy moves it as far as that handover in one step, so the newest
 * handover at or below the signing generation whose own certificate the held
 * seats carry, and whose signers it knows, is taken — as many times as it takes
 * (usually once). A handover's messages teach no keys of their own; the policy
 * it installs teaches its finalizers'.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';

import { unpackFinalizerPolicy } from './policyDiff.ts';
import { signerIds, signersCarry } from './root.ts';
import type { SubmitRootArgs } from './withdrawalProof.ts';

/** The policy a client holds, as the steps planned so far leave it. */
export type Held = {
  generation: number;
  /** true / false, or undefined when a signer's weight cannot be read */
  carries: (s: SubmitRootArgs) => Promise<boolean | undefined>;
  /** whether the client knows a key, by its keccak id (bare hex) */
  knows: (id: string) => Promise<boolean>;
};

/** A stored policy handover: the certificate of the block that committed to `generation`, with its pending half. */
export type Handover = { generation: number; submitRoot: SubmitRootArgs };

/** How many handovers one walk may take: more means the client needs its owner's policy repair. */
export const MAX_WALK = 8;

const bare = (h: string) => h.replace(/^0x/, '').toLowerCase();
const idOf = (raw: Uint8Array) => Buffer.from(keccak_256(raw)).toString('hex');

/** The client after installing a handover's pending policy: its seats, its keys and every key known before. */
export function heldAfter(before: Held, h: Handover): Held {
  const policy = unpackFinalizerPolicy(Buffer.from(bare(h.submitRoot.pending.policy), 'hex'));
  const keys = new Set(policy.finalizers.map((f) => idOf(f.publicKey)));
  return {
    generation: policy.generation,
    carries: async (s) => signersCarry(s, policy),
    knows: async (id) => keys.has(id) || before.knows(id),
  };
}

/** The signers of `s` the client does not know. */
export async function unknownTo(held: Held, s: SubmitRootArgs): Promise<string[]> {
  const unknown: string[] = [];
  for (const id of signerIds(s)) if (!(await held.knows(id))) unknown.push(id);
  return unknown;
}

export type Walk =
  /** the handovers to install first, oldest first; empty when the certificate verifies as the client stands */
  | { walk: Handover[]; unavailable: null }
  | { walk: Handover[]; unavailable: string };

/**
 * The fewest handovers to walk before `target` verifies. `verifies` is the
 * chain's own rule for the target on a held policy (TON lets the certificate
 * bring a few keys; Sui does not).
 */
export async function planWalk(o: {
  held: Held;
  target: SubmitRootArgs;
  verifies: (held: Held) => Promise<boolean>;
  /** the stored handovers after the client's generation, any order */
  handovers: Handover[];
  /** the newest generation a step may install; the target's signing generation by default */
  upTo?: number;
}): Promise<Walk> {
  const signing = o.upTo ?? Number(o.target.finality.activeGeneration);
  const newestFirst = [...o.handovers].sort((a, b) => b.generation - a.generation);
  const walk: Handover[] = [];
  let held = o.held;
  for (;;) {
    if (await o.verifies(held)) return { walk, unavailable: null };
    if (held.generation >= signing) {
      return { walk, unavailable: `the client holds generation ${held.generation}, and the certificate of generation ${signing} still does not verify on it` };
    }
    if (walk.length === MAX_WALK) {
      return { walk, unavailable: `the client holds generation ${held.generation} after ${MAX_WALK} handovers; generation ${signing} signed: the owner's policy repair is the way` };
    }
    let step: Handover | undefined;
    for (const h of newestFirst) {
      if (h.generation <= held.generation || h.generation > signing) continue;
      if ((await held.carries(h.submitRoot)) !== true) continue;
      if ((await unknownTo(held, h.submitRoot)).length) continue;
      step = h;
      break;
    }
    if (!step) {
      return { walk, unavailable: `no stored handover after generation ${held.generation} is signed by enough of its seats with keys it knows: the owner's policy repair is the way` };
    }
    walk.push(step);
    held = heldAfter(held, step);
  }
}

/** Where a wallet fetches exactly the handovers of a walk (`/v1/handovers`), or null for none. */
export const walkUrl = (walk: Handover[]): string | null =>
  walk.length ? `/v1/handovers?generations=${walk.map((h) => h.generation).join(',')}` : null;
