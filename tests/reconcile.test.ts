/**
 * The follower's reconcile pass: which stored proofs and handovers it builds
 * again, and which it leaves alone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store, withdrawalKey } from '../services/indexer/db.ts';
import { SettlementFollower } from '../services/indexer/savanna.ts';
import { foldProof, IncrementalTree } from '../src/proof/merkle.ts';
import { toHex } from '../src/proof/hex.ts';
import { frontierOf, saveCheckpoint } from '../src/savanna/frontier.ts';
import { LeafStore } from '../src/savanna/leaves.ts';

const chain = { rpc: ['http://node.test'], accounts: { bridge: 'bridge.alcor' } };

/** A follower with nothing behind it but a store and the fields a test names. */
const follower = (store: Store, fields: object): any =>
  Object.assign(Object.create(SettlementFollower.prototype), {
    store, cfg: { savanna: chain, ship: 'ws://node.test', sources: [], leafWindowFactor: 1, leafWindowMinDays: 1 },
    handoversGone: new Set(), handoversFailing: new Map(), handoversDue: new Map(),
    settledOnAntelope: async () => new Map(), freezeMissingHandovers: async () => undefined, pruneWindow: () => undefined,
    ...fields,
  });

const wdraw = (id: number) => ({
  id, owner: 'alice', route_id: 1, amount: 5, domain: 1, recipient: '11'.repeat(20), deadline: 4_000_000_000,
  fee: 0, status: 0, block_num: 100 + id, at: '2026-12-01T00:00:00',
});

test('only an open withdrawal has its old proof built again', async (t) => {
  const store = new Store(':memory:');
  const old = JSON.stringify({ submitRoot: { finality: {} } });
  const row = (id: number, status: 'provable' | 'released' | 'refunded') => {
    store.upsertTransfer({ key: withdrawalKey(id), direction: 'withdrawal', ref: id, status, src_block: 100 + id, src_time: 1 });
    store.putProof(withdrawalKey(id), 'withdrawal', old);
  };
  row(1, 'released');
  row(2, 'refunded');
  row(3, 'provable');
  store.upsertTransfer({ key: withdrawalKey(4), direction: 'withdrawal', ref: 4, status: 'provable', src_block: 104, src_time: 1 });
  store.putProof(withdrawalKey(4), 'withdrawal', JSON.stringify({ submitRoot: { finality: {}, claimed: {} } }));

  const tables: Record<string, unknown[]> = {
    routes: [{ id: 1, domain: 1, vault: '22'.repeat(20), ext_token: '00'.repeat(20), withdraw_ttl: 604_800 }],
    wdraws: [1, 2, 3, 4, 5].map(wdraw),
  };
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: { body: string }) =>
    new Response(JSON.stringify({ rows: tables[JSON.parse(init.body).table] ?? [], more: false })));

  const built: number[] = [];
  await follower(store, { freezeByReplay: async (_burn: number, id: number) => built.push(id) }).reconcile();
  assert.deepEqual(built, [3, 5], '3 has an old proof, 5 has none; 1 and 2 are over, 4 is fresh');
  assert.equal(store.getTransfer(withdrawalKey(1))!.status, 'released');
});

test('a passing failure does not give up an old handover', async () => {
  const store = new Store(':memory:');
  store.putHandover(202, 50, JSON.stringify({ submitRoot: { finality: {} } }));
  // A policy that cannot be decoded stands in for any failure but BeforeRetention.
  store.putPolicy(202, 50, 'not a policy');
  const f = follower(store, {});
  assert.equal(await f.freezeHandover(202, 50), false);
  assert.equal(f.handoversGone.has(202), false, 'tried again next pass');
  assert.equal(f.handoversFailing.has(202), true);
});

test('a rebuilt tree proves a burn under the root as of the block claimed, and knows the root after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tree-'));
  const leaves = new LeafStore(join(dir, 'leaves'), 1);
  const leafOf = (n: number) => new Uint8Array(32).fill(n);
  const tree = new IncrementalTree(0, []);
  const roots = new Map<number, string>();
  for (let n = 1; n <= 40; n++) {
    leaves.append(n, leafOf(n));
    tree.append(leafOf(n));
    roots.set(n, toHex(tree.root()));
    if (n === 8) saveCheckpoint(dir, frontierOf(tree, n, n));
  }
  const store = new Store(':memory:');
  const cfg = { savanna: chain, checkpointDir: dir };
  // Every place the claimed block can take in the tree, the next block's leaf merging into it or not.
  for (let burn = 10; burn < 39; burn++) {
    for (const asOf of [burn, burn + 1]) {
      const t = await follower(store, { cfg, leaves }).treeAt(asOf, asOf + 1, burn);
      assert.equal(t.rootAt(asOf), roots.get(asOf));
      assert.equal(t.rootAt(asOf + 1), roots.get(asOf + 1));
      const path = t.tree.proof(leafOf(burn), roots.get(asOf));
      assert.equal(toHex(foldProof(leafOf(burn), path)), roots.get(asOf));
    }
  }
  leaves.close();
});
