/**
 * The TON vault's logs (contracts/ton/Vault.tolk in the bridge repository;
 * include/alcor/ton_log.hpp reads the first two on Telos): outbound external
 * messages of the vault, found by reading its transactions from toncenter in
 * logical-time order.
 *
 *   deposit#a1c0de01  nonce:uint64 raw:uint128 canonical:uint64 telos_to:uint64 fill_fee:uint64 filler:uint64
 *                     ^[ token:bits256 from:bits256 refund_to:bits256 ]  memo:(Maybe ^Snake)
 *   voided#a1c0de02   id:uint64
 *   released#a1c0de03 id:uint64 recipient:bits256 amount:uint64 fee:uint64
 *
 * Addresses are 256-bit basechain accounts, hex without `0x`; native TON's
 * token is 64 zeros.
 */
import { Cell, type Slice } from '@ton/core';

import type { Toncenter } from './toncenter.ts';

export const LOG = { deposit: 0xa1c0de01, voided: 0xa1c0de02, released: 0xa1c0de03 } as const;

export type TonDeposit = {
  kind: 'deposit';
  nonce: bigint; raw: bigint; canonical: bigint; telosTo: bigint; fillFee: bigint; filler: bigint;
  token: string; from: string; refundTo: string; memo: Buffer;
};
export type TonVoided = { kind: 'voided'; id: bigint };
export type TonReleased = { kind: 'released'; id: bigint; recipient: string; amount: bigint; fee: bigint };
export type TonLog = TonDeposit | TonVoided | TonReleased;

const h256 = (s: Slice) => s.loadBuffer(32).toString('hex');

function snake(c: Cell): Buffer {
  const parts: Buffer[] = [];
  for (let s: Slice | null = c.beginParse(); s;) {
    parts.push(s.loadBuffer(s.remainingBits >> 3));
    s = s.remainingRefs ? s.loadRef().beginParse() : null;
  }
  return Buffer.concat(parts);
}

/** A log from its message body, or null when the body is not one of the vault's logs. */
export function parseTonLog(body: Cell): TonLog | null {
  const s = body.beginParse();
  if (s.remainingBits < 32) return null;
  const op = s.loadUint(32);
  try {
    if (op === LOG.deposit) {
      const nonce = s.loadUintBig(64), raw = s.loadUintBig(128), canonical = s.loadUintBig(64);
      const telosTo = s.loadUintBig(64), fillFee = s.loadUintBig(64), filler = s.loadUintBig(64);
      const a = s.loadRef().beginParse();
      const token = h256(a), from = h256(a), refundTo = h256(a);
      const memo = s.loadBit() ? snake(s.loadRef()) : Buffer.alloc(0);
      return { kind: 'deposit', nonce, raw, canonical, telosTo, fillFee, filler, token, from, refundTo, memo };
    }
    if (op === LOG.voided) return { kind: 'voided', id: s.loadUintBig(64) };
    if (op === LOG.released) return { kind: 'released', id: s.loadUintBig(64), recipient: h256(s), amount: s.loadUintBig(64), fee: s.loadUintBig(64) };
  } catch {
    return null; // a body that starts like a log and is not one: not the vault's
  }
  return null;
}

/** The same, from the body's serialization: for callers holding a cell of another copy of @ton/core. */
export const parseTonLogBoc = (boc: Buffer) => parseTonLog(Cell.fromBoc(boc)[0]);

/**
 * Names a body that opens as a deposit or void and does not read as one, null for any other. The vault
 * has locked or settled something Telos may be unable to read: a person has to look.
 */
export function unreadableTonLog(body: Cell): string | null {
  const s = body.beginParse();
  if (s.remainingBits < 32) return null;
  const op = s.loadUint(32);
  const kind = op === LOG.deposit ? 'deposit' : op === LOG.voided ? 'voided' : null;
  if (!kind || parseTonLog(body)) return null;
  return s.remainingBits >= 64 ? `${kind} ${s.loadUintBig(64)}` : kind;
}

/** What the ledger closes a log by: the deposit's nonce, the withdrawal's id. */
export const ledgerRef = (log: TonLog) => (log.kind === 'deposit' ? log.nonce : log.id).toString();

/** A vault transaction and the logs it sent, with where it is on TON. */
export type TonVaultTx = {
  lt: string;
  /** base64, as toncenter and the liteservers spell it */
  hash: string;
  /** The first transaction of its trace, as toncenter names the trace: base64 too. */
  trace: string;
  /** Unix seconds */
  now: number;
  block: { workchain: number; shard: string; seqno: number };
  logs: TonLog[];
  /** Deposits and voids the vault logged in a form that does not read (`unreadableTonLog`). */
  unreadable: string[];
};

/**
 * The vault's transactions after logical time `afterLt`, oldest first, `limit`
 * at most. An aborted transaction sends nothing and is skipped.
 */
export async function tonVaultTxs(center: Toncenter, vault: string, afterLt: string, limit = 100): Promise<TonVaultTx[]> {
  const r = await center.v3('transactions', { account: vault, start_lt: (BigInt(afterLt) + 1n).toString(), sort: 'asc', limit });
  const out: TonVaultTx[] = [];
  for (const t of r.transactions ?? []) {
    const logs: TonLog[] = [];
    const unreadable: string[] = [];
    if (!t.description?.aborted) {
      for (const m of t.out_msgs ?? []) {
        if (m.destination || !m.message_content?.body) continue;
        const body = Cell.fromBoc(Buffer.from(m.message_content.body, 'base64'))[0];
        const log = parseTonLog(body);
        if (log) logs.push(log);
        const bad = unreadableTonLog(body);
        if (bad) unreadable.push(bad);
      }
    }
    out.push({ lt: String(t.lt), hash: String(t.hash), trace: String(t.trace_id), now: Number(t.now), block: { workchain: t.block_ref.workchain, shard: t.block_ref.shard, seqno: t.block_ref.seqno }, logs, unreadable });
  }
  return out;
}
