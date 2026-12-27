/**
 * The Solana program's own log lines, read into transfer rows
 * (services/indexer/solanaProgram.ts), on mainnet's first deposit address
 * forward (deposit 0) and first release (w:1643), 2026-11-20.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { chainOfDomain } from '../services/indexer/config.ts';
import { solanaRows } from '../services/indexer/solanaProgram.ts';
import { programData } from '../src/solana/program.ts';

const PROGRAM = '3YktyyBix3XjnVGvrViuUGfhD5GCjMz48sRB3UxCf2RM';
const DOMAIN = '4983630567019438759';
const live = JSON.parse(readFileSync(new URL('./solana-logs.json', import.meta.url), 'utf8'));

test("a forward's deposit post: deposit 0, its Solana transaction and the address it came from", () => {
  const x = live.forward;
  const [row, ...more] = solanaRows(DOMAIN, PROGRAM, x.signature, x, x.logs);
  assert.equal(more.length, 0);
  assert.equal(row.key, `d:${DOMAIN}:0`);
  assert.equal(row.status, 'seen');
  assert.equal(row.account, 'merchant1111');
  assert.equal(row.amount, '5000000');
  assert.equal(row.evm_address, 'EKwZZbhocCw4MGuW5ePPdUTHhz51PsfXM47EGJoxQhsF');
  assert.equal(row.token, '069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f00000000001', 'the native mint, as the route names SOL');
  assert.equal(row.src_tx, x.signature);
});

test('a release: w:1643 paid, in its transaction', () => {
  const x = live.release;
  assert.deepEqual(solanaRows(DOMAIN, PROGRAM, x.signature, x, x.logs).map((r) => [r.key, r.status, r.dst_tx]), [['w:1643', 'released', x.signature]]);
});

test("only the program's own lines count: the same line from another program is not a release", () => {
  const x = live.release;
  const line = x.logs.find((l: string) => l.startsWith('Program data: '));
  const other = ['Program Other1111111111111111111111111111111111 invoke [1]', line, 'Program Other1111111111111111111111111111111111 success'];
  assert.equal(programData(other, PROGRAM).length, 0);
  assert.deepEqual(solanaRows(DOMAIN, PROGRAM, x.signature, x, other), []);
});

test("Solana's domain is classified as solana, so a transfer names chain solana on its far side", () => {
  const d = chainOfDomain({ sources: [] } as any, DOMAIN);
  assert.equal(d?.kind, 'solana');
  assert.equal(d?.chain.id, 'solana');
});
