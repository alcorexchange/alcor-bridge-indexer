/** A table page with rows the node did not decode is not an answer: the next endpoint is asked. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { getTableRows } from '../src/net/antelope.ts';

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function node(pages: unknown[]): Promise<{ url: string; asked: () => number }> {
  let asked = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(pages[Math.min(asked++, pages.length - 1)]));
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked: () => asked };
}

const q = { code: 'bridge.alcor', table: 'wdraws' };

test('a row in raw hex sends the page to the next node', async () => {
  const bad = await node([{ rows: [{ id: 1 }, '0200000000000000'], more: false }]);
  const good = await node([{ rows: [{ id: 1 }, { id: 2 }], more: false }]);
  assert.deepEqual(await getTableRows({ rpc: [bad.url, good.url] }, q), [{ id: 1 }, { id: 2 }]);
  assert.equal(bad.asked(), 1);
});

test('the only node is asked again, and no rows at all is an error too', async () => {
  const slow = await node([{ rows: ['02'], more: false }, {}, { rows: [{ id: 2 }], more: false }]);
  assert.deepEqual(await getTableRows({ rpc: [slow.url] }, q), [{ id: 2 }]);
  assert.equal(slow.asked(), 3);
});

test('an empty table is an answer', async () => {
  const empty = await node([{ rows: [], more: false }]);
  assert.deepEqual(await getTableRows({ rpc: [empty.url] }, q), []);
});
