// What settles a NEAR withdrawal (src/near/settle.ts), decided by the vault's rules: a trusted root needs only
// release; a lagging client needs nothing while the held seats carry the certificate; otherwise it is walked,
// jumping to the newest handover the held seats carry; history only for a missing key; never calls the vault
// would refuse.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak_256 } from '@noble/hashes/sha3.js';

import { planNearSettle, type NearClientView, type NearHandover } from '../src/near/settle.ts';
import { settleRefusal } from '../src/near/withdrawal.ts';
import { nearAddress } from '../src/near/logs.ts';
import { packFinalizerPolicy, type FinalizerPolicy } from '../src/savanna/policyDiff.ts';
import type { Registration } from '../src/savanna/registrations.ts';
import type { RootCandidate } from '../src/savanna/root.ts';
import type { WithdrawalArtifact } from '../src/savanna/withdrawalArtifact.ts';

const VAULT = 'alcor-bridge.near';
const DOMAIN = '14338890689662875897';
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const root = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const zero = `0x${'00'.repeat(32)}`;
const MOVED = `0x${'77'.repeat(32)}`;

// Six finalizer keys; policies 10, 11 and 12 rotate one in and one out each, threshold 3 of 4.
const K = Array.from({ length: 7 }, (_, i) => new Uint8Array(96).fill(i + 1));
const id = (k: Uint8Array) => hex(keccak_256(k));
const policy = (generation: number, keys: Uint8Array[]): FinalizerPolicy =>
  ({ generation, threshold: 3n, finalizers: keys.map((publicKey, i) => ({ description: `f${i}`, weight: 1n, publicKey })) });
const P10 = policy(10, [K[1], K[2], K[3], K[4]]);
const P11 = policy(11, [K[2], K[3], K[4], K[5]]);
const P12 = policy(12, [K[3], K[4], K[5], K[6]]);
const byGen = new Map([[10, P10], [11, P11], [12, P12]]);

/** A certificate by `signers` of policy `generation`, of root `n` as of block `asOf`; a handover's when `pending`. */
function cert(o: { generation: number; signers: Uint8Array[]; n: number; asOf: number; pending?: FinalizerPolicy }) {
  const keys = byGen.get(o.generation)!.finalizers.map((f) => f.publicKey);
  let bits = 0;
  keys.forEach((k, i) => { if (o.signers.includes(k)) bits |= 1 << i; });
  const claimed = {
    majorVersion: 1, minorVersion: 0, activeGeneration: o.generation, lastPendingGeneration: o.pending?.generation ?? o.generation,
    finalityMroot: root(o.n), lastPendingPolicyDigest: zero, lastPendingPolicyStart: 1, reversibleBlocksMroot: zero,
    qcClaimBlockNum: o.asOf, qcClaimFinalityDigest: zero, qcClaimTimestamp: 2, timestamp: 3, baseDigest: zero,
  };
  return {
    finality: { ...claimed, finalityMroot: root(0xf0), qcClaimBlockNum: o.asOf + 1 },
    claimed,
    bits: `0x${bits.toString(16).padStart(2, '0')}`,
    signature: `0x${'00'.repeat(256)}`,
    policyKeys: keys.map((k) => `0x${id(k)}`),
    pending: o.pending
      ? { policy: `0x${hex(packFinalizerPolicy(o.pending))}`, bits: '0x0f', signature: `0x${'00'.repeat(256)}` }
      : { policy: '0x', bits: '0x', signature: '0x' },
  };
}
const handover = (to: FinalizerPolicy, signers: Uint8Array[], n: number, asOf: number): NearHandover =>
  ({ generation: to.generation, submitRoot: cert({ generation: to.generation - 1, signers, n, asOf, pending: to }) as any });
// h11 is signed by 1, 2, 3 of policy 10; h12 by 2, 3, 4, 5 of policy 11.
const H11 = handover(P11, [K[1], K[2], K[3]], 11, 1500);
const H12 = handover(P12, [K[2], K[3], K[4], K[5]], 12, 1600);

const artifact = (submitRoot: unknown): WithdrawalArtifact => ({
  vault: `0x${nearAddress(VAULT)}`, burnBlock: 1000, rootBlock: 1001, signedBlock: 1002, certificateBlock: 1003, submitRoot,
  release: {
    id: '744', domain: DOMAIN, token: `0x${nearAddress('usdc.near')}`, recipient: `0x${nearAddress('alice.near')}`,
    amount: '100', fee: '0', deadline: '2000000000', memo: '0x', recvSequence: '1', witness: zero,
    actionSiblings: [], actionPath: '0', majorVersion: 1, minorVersion: 0, blockNum: 1000, timestamp: 2,
    parentTimestamp: 1, finalityDigest: zero, treeSiblings: [zero], treePath: '1', finalityMroot: root(1),
  },
} as any);

const registration = (k: Uint8Array): Registration => ({ finalizer: 'bp', keyId: `0x${id(k)}`, raw: k, pop: new Uint8Array(192).fill(9) });

/** The vault holding policy 10 (its seats and keys), trusting `trusted` roots; counts what it is asked. */
function vaultAt(o: { trusted?: number[]; held?: FinalizerPolicy; extraKeys?: Uint8Array[]; forget?: Uint8Array[] } = {}) {
  const held = o.held ?? P10;
  const asked = { trusted: 0, seat: 0, history: 0 };
  const known = new Set([...held.finalizers.map((f) => hex(f.publicKey)), ...(o.extraKeys ?? []).map(hex)]);
  for (const k of o.forget ?? []) known.delete(hex(k));
  const view: NearClientView = {
    generation: held.generation,
    threshold: held.threshold,
    isTrusted: async (m) => { asked.trusted++; return (o.trusted ?? []).some((n) => root(n).slice(2) === m.replace(/^0x/, '')); },
    seat: async (raw) => {
      asked.seat++;
      return held.finalizers.some((f) => hex(f.publicKey) === raw) ? { generation: held.generation, weight: 1n } : null;
    },
    knows: async (raw) => known.has(raw),
  };
  return { view, asked };
}
const rawOf = (k: string) => K.map(hex).find((raw) => id(Buffer.from(raw, 'hex')) === k);

async function plan(o: {
  submitRoot: unknown; vault: ReturnType<typeof vaultAt>; handovers?: NearHandover[]; registrations?: Registration[];
  candidates?: RootCandidate[]; pastDeadline?: boolean; historyDown?: boolean;
}) {
  const p = await planNearSettle({
    vault: VAULT, artifact: artifact(o.submitRoot), domain: DOMAIN, view: o.vault.view, rawOf,
    handovers: o.handovers ?? [], candidates: o.candidates ?? [],
    move: (t) => ({ treeSiblings: [MOVED], treePath: '0', finalityMroot: t.mroot }) as any,
    registrations: async () => {
      o.vault.asked.history++;
      if (o.historyDown) throw new Error('Hyperion is down');
      return o.registrations ?? [];
    },
    token: 'usdc.near', recipient: null, pastDeadline: o.pastDeadline ?? false,
  });
  if (!p.unavailable) assert.equal(settleRefusal(VAULT, p.calls), null, 'the plan passes the courier\'s check');
  return { ...p, methods: p.calls.map((c) => c.method) };
}

test('a trusted root: release alone, without history or seats', async () => {
  const vault = vaultAt({ trusted: [1] });
  const p = await plan({ submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5], K[6]], n: 1, asOf: 1000 }), vault, handovers: [H11, H12] });
  assert.deepEqual(p.methods, ['release']);
  assert.deepEqual(p.walk, []);
  assert.equal(p.root.trusted, true);
  assert.equal(vault.asked.history, 0);
  assert.equal(vault.asked.seat, 0);
});

test('a client behind the signing generation whose seats still carry the certificate: no walk (w:744 / w:745)', async () => {
  // signed by 2, 3, 4, 5 of policy 11; the vault's policy 10 seats 2, 3 and 4: weight 3 of 3
  const carried = await plan({
    submitRoot: cert({ generation: 11, signers: [K[2], K[3], K[4], K[5]], n: 1, asOf: 1000 }), vault: vaultAt(),
    handovers: [H11, H12], registrations: [registration(K[5])],
  });
  assert.deepEqual(carried.walk, []);
  assert.deepEqual(carried.methods, ['register_key', 'submit_root', 'release']);
  assert.equal(carried.calls[0].args.key, Buffer.from(K[5]).toString('base64'));

  const allKnown = vaultAt({ extraKeys: [K[5]] });
  const plain = await plan({ submitRoot: cert({ generation: 11, signers: [K[2], K[3], K[4], K[5]], n: 1, asOf: 1000 }), vault: allKnown, handovers: [H11, H12] });
  assert.deepEqual(plain.methods, ['submit_root', 'release']);
  assert.equal(allKnown.asked.history, 0, 'no history when every signer is known');
});

test('seats that no longer carry: one jump to the newest handover they carry, its new key taught', async () => {
  const vault = vaultAt();
  const p = await plan({
    submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5], K[6]], n: 1, asOf: 1000 }), vault,
    handovers: [H11, H12], registrations: [registration(K[5])],
  });
  // h12 is signed by 2, 3, 4 (seated in 10) and 5 (unknown: taught); installing 12 teaches 6
  assert.deepEqual(p.walk, [12]);
  assert.deepEqual(p.methods, ['register_key', 'submit_root', 'install_policy', 'submit_root', 'release']);
  assert.equal((p.calls[1].args as any).finality.active_generation, 11);
  assert.equal((p.calls[3].args as any).finality.active_generation, 12);
});

test('a key no history holds: the walk goes one generation at a time, each policy teaching the next keys', async () => {
  const p = await plan({
    submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5], K[6]], n: 1, asOf: 1000 }), vault: vaultAt(),
    handovers: [H12, H11], registrations: [],
  });
  assert.deepEqual(p.walk, [11, 12]);
  assert.deepEqual(p.methods, ['submit_root', 'install_policy', 'submit_root', 'install_policy', 'submit_root', 'release']);

  // the same walk while Telos's history cannot be read: it needs none of it
  const down = await plan({
    submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5], K[6]], n: 1, asOf: 1000 }), vault: vaultAt(),
    handovers: [H12, H11], historyDown: true,
  });
  assert.deepEqual(down.methods, p.methods);
  // one that needs it says why
  const stuck = await plan({
    submitRoot: cert({ generation: 11, signers: [K[2], K[3], K[4], K[5]], n: 1, asOf: 1000 }), vault: vaultAt(), historyDown: true,
  });
  assert.deepEqual(stuck.calls, []);
  assert.match(stuck.unavailable ?? '', /regfinkey history could not be read \(Hyperion is down\).*try again later/);
  assert.deepEqual(stuck.unknownSigners, [], 'a key the history could not be asked about is not named unknown');
  assert.doesNotMatch(stuck.unavailable ?? '', /set_policy/);
});

test('a frozen certificate no walk reaches: settled on a trusted root that covers the burn', async () => {
  // signed by 3, 4, 5 of policy 11: policy 10 seats only 3 and 4, and no handover is stored
  const frozen = cert({ generation: 11, signers: [K[3], K[4], K[5]], n: 1, asOf: 1000 });
  const later: RootCandidate = { submitRoot: cert({ generation: 11, signers: [K[2], K[3], K[4]], n: 9, asOf: 1100 }), source: 'withdrawal', domain: DOMAIN };
  const p = await plan({ submitRoot: frozen, vault: vaultAt({ trusted: [9] }), candidates: [later] });
  assert.equal(p.unavailable, null);
  assert.deepEqual(p.methods, ['release']);
  assert.equal(p.root.moved, true);
  assert.equal(p.root.mroot, root(9));
  // without it: unavailable, the frozen root's reason kept
  const none = await plan({ submitRoot: frozen, vault: vaultAt(), candidates: [] });
  assert.match(none.unavailable ?? '', /no stored handover after generation 10/);
});

test('roots are planned in turn until one settles: one the vault cannot be taught does not hide the next', async () => {
  // frozen: 3, 4, 5 of policy 11 carry only two held seats; no handover is stored
  const frozen = cert({ generation: 11, signers: [K[3], K[4], K[5]], n: 1, asOf: 1000 });
  // the newest: 2, 3, 4 carry the held seats, but 5's key is in no history: chosen first, and fails
  const untaught: RootCandidate = { submitRoot: cert({ generation: 11, signers: [K[2], K[3], K[4], K[5]], n: 8, asOf: 1300 }), source: 'withdrawal', domain: DOMAIN };
  // older: 2, 3, 4, all held keys
  const known: RootCandidate = { submitRoot: cert({ generation: 11, signers: [K[2], K[3], K[4]], n: 7, asOf: 1200 }), source: 'withdrawal', domain: DOMAIN };
  const p = await plan({ submitRoot: frozen, vault: vaultAt(), candidates: [untaught, known] });
  assert.equal(p.unavailable, null);
  assert.equal(p.root.mroot, root(7));
  assert.deepEqual(p.methods, ['submit_root', 'release']);
  const alone = await plan({ submitRoot: frozen, vault: vaultAt(), candidates: [untaught] });
  assert.deepEqual(alone.calls, []);
});

test('an old certificate moved onto a root that fails is moved onto the next, for release and expire', async () => {
  // signed by 1, 2, 3 of policy 10; the vault holds 12 and has not learnt 6's key
  const old = cert({ generation: 10, signers: [K[1], K[2], K[3]], n: 1, asOf: 1000 });
  const untaught: RootCandidate = { submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[6]], n: 8, asOf: 1800 }), source: 'withdrawal', domain: DOMAIN };
  const known: RootCandidate = { submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5]], n: 7, asOf: 1700 }), source: 'withdrawal', domain: DOMAIN };
  for (const pastDeadline of [false, true]) {
    const p = await plan({ submitRoot: old, vault: vaultAt({ held: P12, forget: [K[6]] }), candidates: [untaught, known], pastDeadline });
    assert.equal(p.unavailable, null);
    assert.equal(p.root.mroot, root(7));
    assert.deepEqual(p.methods, ['submit_root', pastDeadline ? 'expire' : 'release']);
  }
});

test('no handover the seats carry: unavailable, no calls', async () => {
  const p = await plan({ submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5], K[6]], n: 1, asOf: 1000 }), vault: vaultAt(), handovers: [] });
  assert.match(p.unavailable ?? '', /no stored handover after generation 10/);
  assert.deepEqual(p.calls, []);
});

test('an old certificate the newer held policy no longer takes: moved onto a newer root, for release and expire', async () => {
  // signed by 1, 2, 3 of policy 10; the vault holds 12, which seats only 3 of them
  const old = cert({ generation: 10, signers: [K[1], K[2], K[3]], n: 1, asOf: 1000 });
  const newer: RootCandidate = { submitRoot: cert({ generation: 12, signers: [K[3], K[4], K[5]], n: 5, asOf: 1700 }), source: 'withdrawal', domain: DOMAIN };
  for (const pastDeadline of [false, true]) {
    const p = await plan({ submitRoot: old, vault: vaultAt({ held: P12 }), candidates: [newer], pastDeadline });
    assert.equal(p.root.moved, true);
    assert.deepEqual(p.methods, ['submit_root', pastDeadline ? 'expire' : 'release']);
    assert.equal((p.calls[0].args as any).finality.active_generation, 12);
    assert.deepEqual((p.calls[1].args as any).proof.tree_siblings, [Buffer.from(MOVED.slice(2), 'hex').toString('base64')]);
  }
  const none = await plan({ submitRoot: old, vault: vaultAt({ held: P12 }), candidates: [], pastDeadline: true });
  assert.match(none.unavailable ?? '', /no longer carry/);
  assert.deepEqual(none.calls, []);
});
