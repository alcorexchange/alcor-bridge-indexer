// When /health (and so the watch's Telegram alerts) says a Telos light client needs its policy advanced: while
// its held seats still have weight to spare, not only once claims there already have to walk a handover.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { quorumAlarm } from '../services/indexer/api/health.ts';

const q = (present: number) => ({ threshold: 15, present, spare: present - 15 });

test('quiet while more than two of the held seats\' weight is to spare, however far the client lags', () => {
  assert.equal(quorumAlarm('TON', 265, 291, q(18), 'x'), null);
});

test('a warning at two or one to spare, naming how to advance it', () => {
  const two = quorumAlarm('TON', 285, 291, q(17), 'contracts/ton/scripts/advance-policy.ts');
  assert.match(two!, /TON Telos client holds generation 285, Telos is on 291: 17 of its seats' weight still finalizes, the threshold is 15 — 2 to spare/);
  assert.match(two!, /advance-policy\.ts$/);
  assert.match(quorumAlarm('TON', 285, 291, q(16), 'x')!, /1 to spare/);
});

test('at none to spare, claims walk a handover first: said as such', () => {
  const none = quorumAlarm('Sui', 285, 291, q(15), 'scripts/sui-advance-policy.ts')!;
  assert.match(none, /must walk a handover first; advance it now/);
  assert.match(quorumAlarm('Sui', 285, 291, q(13), 'x')!, /advance it now/);
});
