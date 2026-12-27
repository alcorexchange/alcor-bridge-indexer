/** The courier's forwards, read into the store and tied to the deposits they made. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { followForwards } from '../services/indexer/forwards.ts';
import { Store, depositKey } from '../services/indexer/db.ts';

test('forwards are read from where the last read ended, that second included, and each is stored once', async () => {
  const asked: string[] = [];
  const forwards = [
    { chain: 'bsc', domain: '56', tx: '0xa', at: 100, tokens: [{ symbol: 'USDT', sent: '6000000' }] },
    { chain: 'bsc', domain: '56', tx: '0xb', at: 200, tokens: [{ symbol: 'BNB', sent: '1000000' }, { symbol: 'USDT', sent: '5' }] },
  ];
  const server = createServer((req, res) => {
    asked.push(req.url!);
    const since = Number(new URL(req.url!, 'http://x').searchParams.get('since'));
    res.end(JSON.stringify({ forwards: forwards.filter((f) => f.at >= since) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = new Store(':memory:');
  try {
    store.upsertTransfer({
      key: depositKey(56, 1), direction: 'deposit', ref: 1, status: 'seen', domain: '56', amount: '5994120', src_tx: '0xa',
      src_block: 1, src_time: 100,
    });
    assert.equal(await followForwards(store, api), 3);
    assert.equal(await followForwards(store, api), 0);
    assert.deepEqual(asked, ['/v1/forwards?since=0', '/v1/forwards?since=200']);
    const row = store.getTransfer(depositKey(56, 1))!;
    assert.equal(store.forwardSent(row, 'USDT'), '6000000');
    assert.equal(store.forwardSent(row, 'BNB'), undefined);
  } finally {
    server.close();
    store.close();
  }
});
