/**
 * What the courier holds back (deliveries.ts): read whole each time, and let go
 * of when the courier stops answering, so no crossing waits on a wait that may be over.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { courierWait, rememberDeliveries, type CourierWait } from '../services/indexer/deliveries.ts';

const wait = (key: string): CourierWait => ({ key, chain: 'mainnet', reason: 'gas', since: 1, gasPrice: '2000000000', coversGasPrice: '990000000' });

test('each reading replaces the last, and an old one holds nothing', () => {
  rememberDeliveries([wait('w:1'), wait('w:2')], 0);
  assert.equal(courierWait('w:1', 1000)?.reason, 'gas');
  rememberDeliveries([wait('w:2')], 1000);
  assert.equal(courierWait('w:1', 2000), undefined, 'gone from the courier: gone here');
  assert.equal(courierWait('w:2', 2000)?.key, 'w:2');
  assert.equal(courierWait('w:2', 1000 + 10 * 60_000 + 1), undefined, 'ten minutes without a reading: let go');
});
