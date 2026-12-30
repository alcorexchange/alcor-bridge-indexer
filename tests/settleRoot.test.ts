// Which Telos root a TON withdrawal settles against (src/savanna/root.ts): the frozen one while the vault
// trusts it or can check its certificate, else another root the proof is moved onto — a handover's or
// another withdrawal's — else it says none can be had now (reviews of 1f21ae2 R1, of daaddf5 R4).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3.js';

import type { FinalizerPolicy } from '../src/savanna/policyDiff.ts';
import type { Rebranch } from '../src/savanna/rebranch.ts';
import type { WithdrawalArtifact } from '../src/savanna/withdrawalArtifact.ts';
import { chooseRoot, signersCarry, type RootCandidate } from '../src/savanna/root.ts';

const TON = '1703391080095596199';
const BSC = '56';
const root = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

/** A certificate of root `n`, as of block `asOf`, signed by generation `generation` (a handover's when `pendingTo`). */
function certificate(asOf: number, n: number, generation: number, pendingTo?: number, withClaimed = true) {
  return {
    finality: { majorVersion: 1, minorVersion: 0, activeGeneration: generation, lastPendingGeneration: pendingTo ?? generation, finalityMroot: root(0xf0), qcClaimBlockNum: asOf + 1 },
    ...(withClaimed ? { claimed: { finalityMroot: root(n), qcClaimBlockNum: asOf } } : {}),
    bits: '0x01', policyKeys: [], signature: '0x',
    pending: pendingTo ? { policy: '0x00', bits: '0x01', signature: '0x' } : { policy: '0x', bits: '0x', signature: '0x' },
  } as any;
}
const artifact = (burn: number, n: number, generation: number, domain = TON): WithdrawalArtifact => ({
  burnBlock: burn, rootBlock: burn + 1, signedBlock: burn + 2, certificateBlock: burn + 3, vault: '0x00',
  submitRoot: certificate(burn, n, generation),
  release: { domain, treeSiblings: ['frozen'], treePath: '1', finalityMroot: root(n) } as any,
});
const withdrawal = (burn: number, n: number, generation: number, domain = TON): RootCandidate =>
  ({ submitRoot: certificate(burn, n, generation), source: 'withdrawal', domain });
const handover = (asOf: number, n: number, from: number): RootCandidate =>
  ({ submitRoot: certificate(asOf, n, from, from + 1), source: 'handover', domain: null });

const moved = (target: { mroot: string; block: number }): Rebranch => ({ treeSiblings: [`to ${target.block}`], treePath: '7', finalityMroot: target.mroot });
const trustedOf = (...ns: number[]) => {
  const asked: string[] = [];
  const fn = async (m: string) => { asked.push(m.replace(/^0x/, '')); return ns.some((n) => root(n).slice(2) === m.replace(/^0x/, '')); };
  return { fn, asked };
};
const never = async () => false;
const unknown = async () => undefined;
const base = { domain: TON, move: moved };

test('the frozen root while the vault trusts it, or takes its certificate as it is', async () => {
  const mine = artifact(1000, 1, 228);
  const t = trustedOf(1);
  const a = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 230, carries: never, isTrusted: t.fn, candidates: [withdrawal(2000, 2, 230)] });
  assert.deepEqual([a.trusted, a.moved, a.mroot, a.source], [true, false, root(1), 'frozen'], 'trusted: sent as it is, whatever generation signed it');
  assert.equal(t.asked.length, 1);
  const b = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 228, carries: never, isTrusted: trustedOf().fn, candidates: [withdrawal(2000, 2, 228)] });
  assert.deepEqual([b.trusted, b.moved, b.unavailable], [false, false, null], 'the vault holds the signing generation: checked as is');
  const c = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 227, carries: never, isTrusted: trustedOf().fn, candidates: [] });
  assert.equal(c.moved, false, 'signed by a newer generation: the handovers walk the vault there first');
  const d = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 230, carries: async () => true, isTrusted: trustedOf().fn, candidates: [withdrawal(2000, 2, 230)] });
  assert.deepEqual([d.moved, d.unavailable], [false, null], 'an older generation whose signers still carry the vault\'s threshold: checked as is');
});

test('no later withdrawal: moved onto the handover root the vault trusts since it walked it (daaddf5 R4)', async () => {
  const mine = artifact(1000, 1, 1000);
  const r = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 1001, carries: never, isTrusted: trustedOf(5).fn, candidates: [handover(1500, 5, 1000)] });
  assert.deepEqual([r.trusted, r.moved, r.mroot, r.asOf, r.source, r.unavailable], [true, true, root(5), 1500, 'handover', null]);
  assert.deepEqual(r.release.treeSiblings, ['to 1500']);
});

test('a stale certificate: a trusted root first — walked handovers, then its own route\'s, then others\'', async () => {
  const mine = artifact(1000, 1, 228);
  const t = trustedOf(3, 4);
  const r = await chooseRoot({
    ...base, artifact: mine, vaultGeneration: 230, carries: never, isTrusted: t.fn,
    candidates: [withdrawal(900, 9, 230), withdrawal(3000, 3, 229, BSC), withdrawal(2000, 4, 230, TON)],
  });
  assert.deepEqual([r.trusted, r.moved, r.mroot, r.asOf, r.source], [true, true, root(4), 2000, 'withdrawal'], 'TON\'s own trusted root, though BSC\'s is newer');
  assert.equal((r.release as any).domain, TON, 'the rest of the proof is the withdrawal\'s own');
  assert.ok(!t.asked.includes(root(9).slice(2)), 'a root older than the burn is never asked about');
});

test('a stale certificate, nothing trusted: the newest root whose certificate the vault can check', async () => {
  const mine = artifact(1000, 1, 228);
  const r = await chooseRoot({
    ...base, artifact: mine, vaultGeneration: 230, carries: never, isTrusted: trustedOf().fn,
    candidates: [withdrawal(5000, 5, 229), withdrawal(4000, 4, 231), withdrawal(3000, 3, 230), withdrawal(2000, 2, 230)],
  });
  assert.deepEqual([r.trusted, r.mroot, r.submitRoot.finality.activeGeneration], [false, root(3), 230],
    'generation 229 cannot be checked; 230 is the vault\'s own and goes before 231, which needs the handovers walked');
  const carried = await chooseRoot({
    ...base, artifact: mine, vaultGeneration: 230, isTrusted: trustedOf().fn,
    carries: async (s) => s.finality.activeGeneration === 229, candidates: [withdrawal(5000, 5, 229), withdrawal(4000, 4, 231)],
  });
  assert.equal(carried.mroot, root(5), 'an older generation whose signers still carry the threshold goes before a newer one');
});

test('never a branch that does not fold: a root the leaf window cannot reach, or that folds elsewhere, is passed over', async () => {
  const r = await chooseRoot({
    ...base, artifact: artifact(1000, 1, 228), vaultGeneration: 230, carries: never, isTrusted: trustedOf().fn,
    candidates: [withdrawal(4000, 4, 230), withdrawal(3000, 3, 230), withdrawal(2000, 2, 230), handover(2500, 7, 229, )],
    move: (t) => {
      if (t.block === 4000) throw new Error('leaves for block 4000 are outside the retained window');
      if (t.block === 3000) return { ...moved(t), finalityMroot: root(77) };
      return moved(t);
    },
  });
  assert.equal(r.mroot, root(2));
});

test('nothing reachable: unavailable, whether the frozen signers are known to fall short or their weight cannot be read (9b1c410 R5)', async () => {
  const mine = artifact(1000, 1, 228);
  const candidates = [withdrawal(900, 9, 230), { ...handover(2000, 2, 229), submitRoot: certificate(2000, 2, 229, 230, false) }];
  const short = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 230, carries: never, isTrusted: trustedOf().fn, candidates });
  assert.equal(short.moved, false);
  assert.match(short.unavailable!, /no longer carry/);
  const blind = await chooseRoot({ ...base, artifact: mine, vaultGeneration: 230, carries: unknown, isTrusted: trustedOf().fn, candidates });
  assert.match(blind.unavailable!, /could not be read/, 'never messages the vault may refuse');
});

test('the vault is asked about a few candidates only: each answer is a toncenter call', async () => {
  const t = trustedOf();
  await chooseRoot({
    ...base, artifact: artifact(1000, 1, 228), vaultGeneration: 230, carries: never, isTrusted: t.fn, trustChecks: 2,
    candidates: Array.from({ length: 10 }, (_, i) => withdrawal(2000 + i, 100 + i, 230)),
  });
  assert.equal(t.asked.length, 1 + 2, 'its own root, then two');
});

test('signers carry a policy by their weight in it, as the vault counts them', () => {
  const key = (b: number) => new Uint8Array(96).fill(b);
  const id = (b: number) => `0x${Buffer.from(keccak_256(key(b))).toString('hex')}`;
  const policy: FinalizerPolicy = { generation: 230, threshold: 3n, finalizers: [1, 2, 3, 4].map((b) => ({ description: `f${b}`, weight: 1n, publicKey: key(b) })) };
  // signed by keys 1, 2, 9 (bits 0, 1, 2 of the signing policy's order 1, 2, 9, 3)
  const s = { bits: '0x07', policyKeys: [id(1), id(2), id(9), id(3)] } as any;
  assert.equal(signersCarry(s, policy), false, '9 holds no seat: weight 2 of 3');
  assert.equal(signersCarry({ ...s, bits: '0x0b' }, policy), true, '1, 2 and 3: weight 3');
});
