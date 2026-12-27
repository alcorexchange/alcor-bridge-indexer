/**
 * The Solana half of each crossing, from the bridge program's own transactions.
 *
 * The Telos half comes from the stream, as on every route. What only Solana
 * knows is written here: a deposit's Solana transaction (its Wormhole post), and
 * a withdrawal's end — `released` (paid; nothing on Telos will ever say so) or a
 * `voided` post (expired; the relayer brings it to Telos and the ledger's refund
 * ends the row). Only what the program logged itself counts, not a program it
 * called or one beside it in the transaction (`programData`).
 *
 * The program's transactions are read from its signatures at `finalized`,
 * oldest first; the cursor — the last one applied — is kept in the store. A
 * transaction no endpoint serves yet stops the pass there, to be read again.
 */
import { solanaAddress } from '../../src/chains/solana.ts';
import { fromBase58 } from '../../src/near/lightclient.ts';
import { getTableRows } from '../../src/net/antelope.ts';
import { jsonRpcAny } from '../../src/net/fetchJson.ts';
import { uint64ToName } from '../../src/proof/pack.ts';
import { decodeDepositPayload, decodeVoidedPayload, programData } from '../../src/solana/program.ts';
import type { IndexerConfig, SolanaConfig } from './config.ts';
import { depositKey, withdrawalKey, type Store } from './db.ts';

const PAGE = 1000;

/** The program the ledger's route to `domain` names, base58; undefined while there is no route. */
async function routeProgram(cfg: IndexerConfig, domain: string): Promise<string | undefined> {
  const routes = await getTableRows<any>(cfg.savanna, { code: cfg.accounts.bridge, table: 'routes' });
  const r = routes.find((x) => String(x.domain) === domain);
  return r ? solanaAddress(String(r.vault)) : undefined;
}

type Signature = { signature: string; err: unknown; slot: number };
type Tx = { slot: number; blockTime: number | null; meta: { err: unknown; logMessages: string[] | null } | null };

/** The program's signatures after `until`, oldest first. */
async function signaturesSince(rpc: string[], program: string, until: string | undefined): Promise<Signature[]> {
  const out: Signature[] = [];
  let before: string | undefined;
  for (;;) {
    const page: Signature[] = (await jsonRpcAny(rpc, 'getSignaturesForAddress', [
      program, { limit: PAGE, commitment: 'finalized', ...(until ? { until } : {}), ...(before ? { before } : {}) },
    ])) ?? [];
    out.push(...page);
    if (page.length < PAGE) return out.reverse();
    before = page[page.length - 1].signature;
  }
}

/** One transaction's rows, as the program logged them. */
export function solanaRows(domain: string, program: string, signature: string, tx: Pick<Tx, 'slot' | 'blockTime'>, logs: string[]) {
  const at = tx.blockTime ?? Math.floor(Date.now() / 1000);
  const rows: Parameters<Store['upsertTransfer']>[0][] = [];
  for (const f of programData(logs, program)) {
    const tag = f[0].toString();
    if (tag === 'released' && f.length === 5) {
      const id = f[1].readBigUInt64LE();
      rows.push({
        key: withdrawalKey(String(id)), direction: 'withdrawal', ref: Number(id), status: 'released',
        firstSeen: { block: 0, time: at }, dst_block: tx.slot, dst_time: at, dst_tx: signature,
      });
    } else if (tag === 'voided' && f.length === 3) {
      const { id } = decodeVoidedPayload(f[1]);
      // An expiry is not the end: the ledger's refund is, read from the stream.
      rows.push({
        key: withdrawalKey(String(id)), direction: 'withdrawal', ref: Number(id), status: 'expired',
        firstSeen: { block: 0, time: at }, dst_block: tx.slot, dst_time: at, dst_tx: signature,
      });
    } else if (tag === 'deposit' && f.length === 3 && f[2].readBigUInt64LE() !== 0xffffffffffffffffn) {
      // A ReEmit (index u64::MAX) posts a deposit again: its transaction is not the deposit's.
      const d = decodeDepositPayload(f[1]);
      rows.push({
        key: depositKey(domain, Number(d.nonce)), direction: 'deposit', ref: Number(d.nonce),
        // The credit on Telos moves it on; `seen` never moves a row backwards.
        status: 'seen', domain,
        token: fromBase58(d.token).toString('hex'),
        account: uint64ToName(d.telosTo),
        evm_address: d.from,
        amount: String(d.canonical),
        memo: d.memo.length ? d.memo.toString() : undefined,
        src_tx: signature, src_block: tx.slot,
        firstSeen: { block: tx.slot, time: at },
      });
    }
  }
  return rows;
}

/** Read the program's new transactions since the stored cursor and write their rows; how many rows were written. */
export async function followSolanaProgram(cfg: IndexerConfig, store: Store, solana: SolanaConfig): Promise<number> {
  const domain = solana.chain.domain;
  const program = await routeProgram(cfg, domain);
  if (!program) return 0;
  const cursorKey = `solana:${solana.chain.id}:${program}:cursor`;
  let applied = 0;
  for (const s of await signaturesSince(solana.rpc, program, store.getMeta(cursorKey))) {
    if (!s.err) {
      const tx: Tx | null = await jsonRpcAny(solana.rpc, 'getTransaction', [s.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }]);
      if (!tx?.meta) return applied;
      for (const row of solanaRows(domain, program, s.signature, tx, tx.meta.logMessages ?? [])) {
        store.upsertTransfer(row);
        console.log(`[solana] ${row.key} ${row.status} in ${s.signature}`);
        applied++;
      }
    }
    store.setMeta(cursorKey, s.signature);
  }
  return applied;
}
