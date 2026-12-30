// Which handovers a lagging light client walks (src/savanna/walk.ts), as TON and Sui proofs use it: none while
// the held seats carry the certificate and its keys are known, however far behind; otherwise the fewest, jumping
// to the newest handover the held seats carry (the TON w:1610 / w:1612 loop of 2026-11-20 walked every one).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3.js';

import { packFinalizerPolicy, type FinalizerPolicy } from '../src/savanna/policyDiff.ts';
import { signersCarry } from '../src/savanna/root.ts';
import { Store } from '../services/indexer/db.ts';
import { storedHandovers } from '../services/indexer/api/settle.ts';
import { strandedAt } from '../services/indexer/api/sui.ts';
import { planWalk, unknownTo, walkUrl, type Handover, type Held } from '../src/savanna/walk.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const zero = `0x${'00'.repeat(32)}`;
const K = Array.from({ length: 10 }, (_, i) => new Uint8Array(96).fill(i + 1));
const id = (k: Uint8Array) => hex(keccak_256(k));
const policy = (generation: number, keys: Uint8Array[]): FinalizerPolicy =>
  ({ generation, threshold: 3n, finalizers: keys.map((publicKey, i) => ({ description: `f${i}`, weight: 1n, publicKey })) });

// Policies 10..14 rotate one key each: 10 = 1234, 11 = 2345, 12 = 3456, 13 = 4567, 14 = 5678 (threshold 3 of 4).
const P = new Map([10, 11, 12, 13, 14].map((g) => [g, policy(g, K.slice(g - 9, g - 5))]));

function cert(generation: number, signers: Uint8Array[], pending?: FinalizerPolicy): any {
  const keys = P.get(generation)!.finalizers.map((f) => f.publicKey);
  let bits = 0;
  keys.forEach((k, i) => { if (signers.includes(k)) bits |= 1 << i; });
  const finality = {
    majorVersion: 1, minorVersion: 0, activeGeneration: generation, lastPendingGeneration: pending?.generation ?? generation,
    finalityMroot: zero, lastPendingPolicyDigest: zero, lastPendingPolicyStart: 1, reversibleBlocksMroot: zero,
    qcClaimBlockNum: 1, qcClaimFinalityDigest: zero, qcClaimTimestamp: 2, timestamp: 3, baseDigest: zero,
  };
  return {
    finality, claimed: finality,
    bits: `0x${bits.toString(16).padStart(2, '0')}`,
    signature: `0x${'00'.repeat(256)}`,
    policyKeys: keys.map((k) => `0x${id(k)}`),
    pending: pending
      ? { policy: `0x${hex(packFinalizerPolicy(pending))}`, bits: '0x0f', signature: `0x${'00'.repeat(256)}` }
      : { policy: '0x', bits: '0x', signature: '0x' },
  };
}
const all = (g: number) => P.get(g)!.finalizers.map((f) => f.publicKey);
const handover = (g: number): Handover => ({ generation: g, submitRoot: cert(g - 1, all(g - 1), P.get(g)) });
const H = [11, 12, 13, 14].map(handover);

/** A client holding `g`: its seats, and the keys of every policy up to it. */
function heldAt(g: number): Held {
  const keys = new Set([...P.values()].filter((p) => p.generation <= g).flatMap((p) => p.finalizers.map((f) => id(f.publicKey))));
  return { generation: g, carries: async (s) => signersCarry(s, P.get(g)!), knows: async (k) => keys.has(k) };
}
// Sui's rule: seats carry and every signer is known.
const strict = (target: any) => async (h: Held) => (await h.carries(target)) === true && !(await unknownTo(h, target)).length;

test('a lag alone walks nothing: generation 11 signed, client at 10, three of its seats signed', async () => {
  const target = cert(11, [K[2], K[3], K[4]]); // 11 = 2345: 2, 3, 4 seat in 10 and are known
  const plan = await planWalk({ held: heldAt(10), target, verifies: strict(target), handovers: H });
  assert.equal(plan.unavailable, null);
  assert.deepEqual(plan.walk, []);
  assert.equal(walkUrl(plan.walk), null);
});

test('the TON rule lets a certificate bring a new key: still nothing walked', async () => {
  const target = cert(12, [K[3], K[4], K[5]]); // 12 = 3456: 3, 4 seat in 10 (two), 5 is new — does not carry
  const held = heldAt(10);
  assert.equal(await held.carries(target), false);
  const target2 = cert(11, [K[2], K[3], K[4], K[5]]); // 2, 3, 4 seat in 10; 5 unknown to 10
  const verifies = async (h: Held) => (await h.carries(target2)) === true && (await unknownTo(h, target2)).length <= 1;
  const plan = await planWalk({ held, target: target2, verifies, handovers: H });
  assert.deepEqual(plan.walk, []);
  // Sui's rule refuses the unknown key: one step, to the newest handover the held seats carry
  const sui = await planWalk({ held, target: target2, verifies: strict(target2), handovers: H });
  assert.deepEqual(sui.walk.map((h) => h.generation), [11]);
});

test('when the held seats do not carry, the fewest steps: the newest handover they carry, not every one', async () => {
  const target = cert(14, all(14)); // 14 = 5678: none seat in 10
  const plan = await planWalk({ held: heldAt(10), target, verifies: strict(target), handovers: H });
  assert.equal(plan.unavailable, null);
  // 10's seats carry h12 too (signed by 2, 3, 4 of 11), but its signer 5 is a key 10 does not know and a handover
  // teaches none: so one step at a time here, each policy bringing the next one's new key
  assert.deepEqual(plan.walk.map((h) => h.generation), [11, 12, 13, 14]);
  assert.equal(walkUrl(plan.walk), '/v1/handovers?generations=11,12,13,14');
});

test('a handover signed by an older policy the held seats still carry is jumped to at once', async () => {
  // h13' signed by policy 11's keys 2, 3, 4 — all seated in 10 — installs 13 straight away
  const jump: Handover = { generation: 13, submitRoot: cert(11, [K[2], K[3], K[4]], P.get(13)) };
  const target = cert(13, all(13));
  const plan = await planWalk({ held: heldAt(10), target, verifies: strict(target), handovers: [H[0], H[1], jump] });
  assert.deepEqual(plan.walk.map((h) => h.generation), [13]);
});

test('no handover the held seats carry: unavailable, nothing to walk', async () => {
  const target = cert(14, all(14));
  const plan = await planWalk({ held: heldAt(10), target, verifies: strict(target), handovers: [H[2], H[3]] });
  assert.ok(plan.unavailable?.includes('policy repair'));
  assert.equal(walkUrl(plan.unavailable ? [] : plan.walk), null);
});

test('a client more than a hundred generations behind is offered every stored handover, the newest too', () => {
  const store = new Store(':memory:');
  for (let g = 250; g <= 387; g++) store.putHandover(g, g, JSON.stringify({ submitRoot: H[0].submitRoot }));
  const offered = storedHandovers({ store } as any, 249, 387).map((h) => h.generation);
  assert.equal(offered.length, 138);
  assert.equal(offered.at(-1), 387);
});

test('a client is stranded only when no walk makes the signing policy verify', async () => {
  const signing = P.get(14)!;
  assert.equal(await strandedAt(heldAt(10), H, signing), null, 'keys it lacks, and a walk brings them');
  assert.equal(await strandedAt(heldAt(14), [], signing), null, 'it holds that policy');
  assert.match((await strandedAt(heldAt(10), H.slice(0, 2), signing))!, /no stored handover after generation 12/, 'the newest handovers are missing');
  assert.match((await strandedAt(heldAt(10), H.slice(-1), signing))!, /no stored handover after generation 10/, 'those between are missing');
});
