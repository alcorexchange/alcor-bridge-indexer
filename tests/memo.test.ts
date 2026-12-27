/**
 * memo: one computation at a time, kept for a time that may depend on the value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { memo, remembered } from '../services/indexer/memo.ts';

test('a value is kept for as long as its own ttl says', async () => {
  let calls = 0;
  const read = memo((v: { partial: boolean }) => (v.partial ? 0 : 60_000), async () => {
    calls += 1;
    return { partial: calls === 1 };
  });
  assert.deepEqual(await read(), { partial: true });
  // The partial value was not kept: the next call reads again, and keeps that.
  assert.deepEqual(await read(), { partial: false });
  assert.deepEqual(await read(), { partial: false });
  assert.equal(calls, 2);
});

test('callers arriving together share one computation', async () => {
  let calls = 0;
  const read = memo(60_000, async () => ++calls);
  assert.deepEqual(await Promise.all([read(), read(), read()]), [1, 1, 1]);
});

test('with staleMs, a value past its time is answered at once while the next is read', async () => {
  let calls = 0;
  let release: () => void = () => {};
  const read = memo(0, async () => {
    calls += 1;
    if (calls > 1) await new Promise<void>((r) => { release = r; });
    return calls;
  }, { staleMs: 60_000 });
  assert.equal(await read(), 1);
  // Past its time (ttl 0): the old value at once, one recompute behind it.
  assert.equal(await read(), 1);
  assert.equal(await read(), 1);
  assert.equal(calls, 2);
  release();
  await new Promise((r) => setImmediate(r));
  const next = read();
  assert.equal(await next, 2);
});

test('without staleMs, a value past its time is waited for', async () => {
  let calls = 0;
  const read = memo(0, async () => ++calls);
  assert.equal(await read(), 1);
  assert.equal(await read(), 2);
});

test('remembered keeps only the answers it is told to, per arguments', async () => {
  const asked: string[] = [];
  const answers: Record<string, boolean | null> = { a: true, b: false, c: null };
  const exists = remembered(60_000, (v: boolean | null) => v === true, async (name: string) => {
    asked.push(name);
    return answers[name];
  });
  assert.deepEqual(await Promise.all([exists('a'), exists('a'), exists('b'), exists('c')]), [true, true, false, null]);
  assert.deepEqual(await Promise.all([exists('a'), exists('b'), exists('c')]), [true, false, null]);
  // `a` once, together and after; `b` and `c` asked again.
  assert.deepEqual(asked, ['a', 'b', 'c', 'b', 'c']);
});

test('remembered asks again after a failure', async () => {
  let calls = 0;
  const read = remembered(60_000, () => true, async (_chain: string) => {
    calls += 1;
    if (calls === 1) throw new Error('node down');
    return 8;
  });
  await assert.rejects(read('wax'), /node down/);
  assert.equal(await read('wax'), 8);
  assert.equal(await read('wax'), 8);
  assert.equal(calls, 2);
});
