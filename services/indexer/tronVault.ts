/**
 * The Tron half of each crossing.
 *
 * The Telos half comes from the stream, as on every route, and it is there that
 * a Tron deposit's row begins: the ledger credits it under the vault's own
 * nonce, as on an EVM route. What only Tron knows is written here, from the
 * vault's logs through java-tron's JSON-RPC, at least 20 blocks below the head —
 * past the 19 that make a block solid:
 *
 *   deposits     which Tron transaction each deposit was: the vault's `Deposit`,
 *                whoever made it (a wallet, a contract, a deposit address);
 *   withdrawals  the end of each one on Tron: the vault's `Released` (paid;
 *                nothing on Telos will ever say so) or `Voided` (expired; the
 *                ledger's refund ends the row).
 *
 * And the proof of each deposit and each void, frozen here as on Base: the VAA
 * the guardians signed for the announcer's message (services/indexer/wormhole.ts,
 * which reads Tron's receipts through the same JSON-RPC), checked against what
 * was published and stored, so it outlives Wormholescan's memory; `close` pushes
 * it to `whgateway`. A message the vault published again (`reannounce`) is found
 * on the core and, for a transfer still open, frozen afresh from it.
 */
import { jsonRpcAny } from '../../src/net/fetchJson.ts';
import { TOPICS } from '../../src/chains/evm.ts';
import { execFor } from '../../src/evm/exec.ts';
import { NotYet } from '../../src/proof/prover.ts';
import type { IndexerConfig, TronConfig } from './config.ts';
import { BOOKED, depositKey, later, voidKey, withdrawalKey, type Store } from './db.ts';
import { WormholeProver, aboutOf, publishedBy, senderTopic } from './wormhole.ts';

/** Blocks below the head a log must be: Tron solidifies a block once 19 SRs built on it. */
const SOLID = 20;
/** Blocks per eth_getLogs call: a little under two hours. */
const STEP = 2000;
/**
 * java-tron answers eth_getLogs past its own head with what it has, silently
 * (checked 2026-12-06), and one URL may put the head and the logs on different
 * nodes: the last RESCAN_BLOCKS (~30 min) are read again every RESCAN_EVERY_MS,
 * and what they show that the store does not have is applied.
 */
const RESCAN_BLOCKS = 600;
const RESCAN_EVERY_MS = 60_000;

type Log = { blockNumber: string; transactionHash: string; topics: string[]; data?: string };

/** Deposit(token, from, amount, canonical, telosTo, nonce, …): the nonce is the fourth data word. */
const nonceOf = (log: Log) => Number(BigInt(`0x${(log.data ?? '').replace(/^0x/, '').slice(3 * 64, 4 * 64) || '0'}`));

/** An indexed address topic's 20 bytes, `0x` hex as the ledger keeps a Tron address. */
const topicAddress = (topic: string) => `0x${topic.slice(-40).toLowerCase()}`;

/**
 * A vault `Deposit`'s row: the Tron transaction of deposit nonce n, its token
 * and who deposited (`Deposit(token indexed, from indexed, …)`) — the party a
 * `T…` search finds it by (activity.ts `partyOf`).
 */
export function tronDepositRow(domain: string, log: Log, at: number) {
  const nonce = nonceOf(log);
  const block = Number(BigInt(log.blockNumber));
  return {
    key: depositKey(domain, nonce), direction: 'deposit' as const, ref: nonce,
    // The credit on Telos moves it on; a log never moves a row backwards.
    status: 'seen' as const, domain,
    token: topicAddress(log.topics[1]!), evm_address: topicAddress(log.topics[2]!),
    src_tx: log.transactionHash.replace(/^0x/, ''), src_block: block,
    firstSeen: { block, time: at },
  };
}

/** One vault log's row: a withdrawal released or voided on Tron. */
export function tronLogRow(log: Log, at: number) {
  const id = BigInt(log.topics[1]);
  const tx = log.transactionHash.replace(/^0x/, '');
  const block = Number(BigInt(log.blockNumber));
  const status: 'released' | 'expired' = log.topics[0] === TOPICS.released ? 'released' : 'expired';
  // An expiry is not the end: the ledger's refund is, read from the stream.
  return {
    key: withdrawalKey(String(id)), direction: 'withdrawal' as const, ref: Number(id), status,
    firstSeen: { block: 0, time: at }, dst_block: block, dst_time: at, dst_tx: tx,
  };
}

/** A transfer whose proof is still to be frozen: its own vault log. */
export type TronToFreeze = { key: string; kind: 'deposit' | 'void'; ref: number; block: number; tx: string; at?: number };

/** What a vault log leaves to freeze: a deposit's message, or a void's; a release, nothing. */
export function toFreezeOf(domain: string, log: Log): TronToFreeze | null {
  const block = Number(BigInt(log.blockNumber));
  const tx = log.transactionHash.replace(/^0x/, '');
  if (log.topics[0] === TOPICS.deposit) {
    const nonce = nonceOf(log);
    return { key: depositKey(domain, nonce), kind: 'deposit', ref: nonce, block, tx };
  }
  if (log.topics[0] === TOPICS.voided) {
    const id = Number(BigInt(log.topics[1]));
    return { key: voidKey(id), kind: 'void', ref: id, block, tx };
  }
  return null;
}

const jsonRpcUrls = (tron: TronConfig) => tron.api.map((u) => `${u.replace(/\/$/, '')}/jsonrpc`);

/** The Wormhole prover for Tron's vault: Base's, over java-tron's JSON-RPC. */
export function tronProver(cfg: IndexerConfig, tron: TronConfig): WormholeProver {
  const chain = {
    id: tron.chain.id,
    // Only a `safe` deposit would ask its route by chain id; Tron's announcer publishes at finality alone.
    chainId: Number(tron.chain.domain),
    vault: tron.vault,
    wormhole: { ...tron.chain.wormhole, announcer: tron.announcer, formerAnnouncers: tron.formerAnnouncers },
  };
  return new WormholeProver(cfg, chain, tron.gateway, execFor(jsonRpcUrls(tron)));
}

const queueKey = (tron: TronConfig) => `tron:${tron.chain.id}:${tron.vault}:to-freeze`;
const queueOf = (store: Store, tron: TronConfig): TronToFreeze[] => JSON.parse(store.getMeta(queueKey(tron)) ?? '[]');
const saveQueue = (store: Store, tron: TronConfig, q: TronToFreeze[]) => store.setMeta(queueKey(tron), JSON.stringify(q));

/** Add to the freezing queue, kept in the store so a restart loses nothing; one entry per key, the newest. */
export function enqueue(store: Store, tron: TronConfig, items: TronToFreeze[]): void {
  if (!items.length) return;
  const q = queueOf(store, tron).filter((x) => !items.some((i) => i.key === x.key));
  saveQueue(store, tron, [...q, ...items]);
}

/**
 * The announcers' messages on the core in a range: each handed to the prover;
 * one published again, in another transaction, for a transfer still open drops
 * what was stored for it and is frozen afresh (as EvmFollower.scanPublished).
 */
async function scanPublished(store: Store, tron: TronConfig, prover: WormholeProver, rpc: string[], from: number, to: number): Promise<void> {
  const logs = await jsonRpcAny(rpc, 'eth_getLogs', [{
    address: prover.core,
    fromBlock: `0x${from.toString(16)}`,
    toBlock: `0x${to.toString(16)}`,
    topics: [TOPICS.messagePublished, prover.announcers.map(senderTopic)],
  }]);
  if (!Array.isArray(logs)) throw new Error(`eth_getLogs on the core answered ${JSON.stringify(logs).slice(0, 120)}, not a list`);
  for (const log of logs) {
    const m = publishedBy(log, prover.core, prover.announcers, Number(BigInt(log.blockNumber)));
    const about = m && aboutOf(m.payload, tron.vault);
    if (!m || !about) continue;
    const ref = Number(about.ref);
    const key = about.kind === 'deposit' ? depositKey(tron.chain.domain, ref) : voidKey(ref);
    prover.notePublished(key, m);
    const own = store.getTransfer(about.kind === 'deposit' ? key : withdrawalKey(ref));
    const ownTx = about.kind === 'deposit' ? own?.src_tx : own?.dst_tx;
    const ownBlock = about.kind === 'deposit' ? own?.src_block : own?.dst_block;
    const tx = String(log.transactionHash).replace(/^0x/, '').toLowerCase();
    if (!own || !ownTx || !ownBlock || tx === String(ownTx).toLowerCase()) continue;
    if (about.kind === 'deposit' ? BOOKED.includes(own.status) : own.status === 'refunded') continue;
    store.dropProof(key);
    // Queued with the repeat's own transaction, kept in the store: a restart reads the message from
    // its receipt again, where the prover's note of it would be gone.
    enqueue(store, tron, [{ key, kind: about.kind, ref, block: m.block, tx, at: Date.now() }]);
    console.log(`[tron] ${key} published again in block ${m.block}; frozen afresh from it`);
  }
}

/** When each long wait or failure was last filed, so it is filed hourly, not every poll. */
const filed = new Map<string, number>();
const fileHourly = (store: Store, kind: string, key: string, detail: string) => {
  const now = Date.now();
  if (now - (filed.get(`${kind}:${key}`) ?? 0) < 3_600_000) return;
  filed.set(`${kind}:${key}`, now);
  store.incident(kind, `${key}: ${detail}`);
};
/** A wait past this is filed: ~76 s is the usual, measured 2026-12-04. */
const NOT_YET_FILED_AFTER_MS = 3_600_000;

/** Freeze every queued transfer whose VAA is out; how many were frozen. */
export async function freezeTron(store: Store, tron: TronConfig, prover: WormholeProver): Promise<number> {
  const q = queueOf(store, tron);
  if (!q.length) return 0;
  const final = await prover.matureBelow();
  const left: TronToFreeze[] = [];
  let frozen = 0;
  for (const p of q) {
    if (store.hasProof(p.key)) continue;
    if (p.block > final) {
      left.push(p);
      continue;
    }
    try {
      const f = await prover.freeze({ key: p.key, kind: p.kind, ref: p.ref, tx: `0x${p.tx}`, address: tron.vault, topic0: p.kind === 'deposit' ? TOPICS.deposit : TOPICS.voided });
      store.putProof(p.key, p.kind, f.body);
      if (p.kind === 'deposit') {
        store.upsertTransfer({
          key: p.key, direction: 'deposit', ref: p.ref, status: 'provable', domain: tron.chain.domain,
          firstSeen: { block: p.block, time: Math.floor(Date.now() / 1000) }, proof_at: Math.floor(Date.now() / 1000),
        });
      }
      frozen++;
      console.log(`[tron] ${p.key} frozen: ${f.signedBy}`);
    } catch (err) {
      left.push(p);
      const why = (err as Error).message;
      if (err instanceof NotYet) {
        if (p.at && Date.now() - p.at > NOT_YET_FILED_AFTER_MS) fileHourly(store, 'proof-missing', p.key, why);
      } else {
        fileHourly(store, 'log-freeze', p.key, why);
        console.log(`[tron] freeze failed for ${p.key}: ${why}`);
      }
    }
  }
  saveQueue(store, tron, left);
  return frozen;
}

/** The vault's logs in `from`..`to`, applied: rows written, deposits and voids queued to freeze. `onlyNew`: what the store already has is left. */
async function applyVaultLogs(store: Store, tron: TronConfig, rpc: string[], from: number, to: number, onlyNew: boolean): Promise<number> {
  const domain = tron.chain.domain;
  const logs = await jsonRpcAny(rpc, 'eth_getLogs', [{
    address: tron.vault,
    fromBlock: `0x${from.toString(16)}`,
    toBlock: `0x${to.toString(16)}`,
    topics: [[TOPICS.released, TOPICS.voided, TOPICS.deposit]],
  }]);
  // Anything but a list moves no cursor: a node that drops logs must not skip them.
  if (!Array.isArray(logs)) throw new Error(`eth_getLogs answered ${JSON.stringify(logs).slice(0, 120)}, not a list`);
  const at = Math.floor(Date.now() / 1000);
  const toFreeze: TronToFreeze[] = [];
  let applied = 0;
  for (const log of logs as Log[]) {
    const row = log.topics[0] === TOPICS.deposit ? tronDepositRow(domain, log, at) : tronLogRow(log, at);
    const had = store.getTransfer(row.key);
    if (onlyNew && had && later(had.status, row.status) === had.status) continue;
    store.upsertTransfer(row);
    const f = toFreezeOf(domain, log);
    if (f) toFreeze.push({ ...f, at: Date.now() });
    console.log(`[tron] ${row.key} ${row.status} in ${log.transactionHash.replace(/^0x/, '')}${onlyNew ? ' (read again: missed the first time)' : ''}`);
    applied++;
  }
  enqueue(store, tron, toFreeze);
  return applied;
}

/** When the last blocks were last read again, by vault. */
const rescannedAt = new Map<string, number>();

/** The vault's new logs; how many rows were written. */
export async function followTron(store: Store, tron: TronConfig, prover: WormholeProver): Promise<number> {
  let applied = 0;
  const rpc = jsonRpcUrls(tron);
  const head = Number(BigInt(await jsonRpcAny(rpc, 'eth_blockNumber', [])));
  const blockKey = `tron:${tron.chain.id}:${tron.vault}:next-block`;
  // From the vault's first block when nothing is stored: without it, history would be skipped unseen.
  const stored = store.getMeta(blockKey);
  if (stored === undefined && tron.fromBlock === undefined) throw new Error('TRON_FROM_BLOCK is not set: where the vault\'s logs start (the block of its deployment, fromBlock)');
  let next = Number(stored ?? tron.fromBlock);
  const solid = head - SOLID;
  while (next <= solid) {
    const to = Math.min(next + STEP - 1, solid);
    applied += await applyVaultLogs(store, tron, rpc, next, to, false);
    await scanPublished(store, tron, prover, rpc, next, to);
    next = to + 1;
    store.setMeta(blockKey, String(next));
  }
  if (Date.now() - (rescannedAt.get(tron.vault) ?? 0) >= RESCAN_EVERY_MS) {
    const from = Math.max(Number(tron.fromBlock ?? 0), next - RESCAN_BLOCKS);
    // The vault's logs only: a deposit's own message is read from its receipt when it is frozen.
    if (from < next) applied += await applyVaultLogs(store, tron, rpc, from, next - 1, true);
    rescannedAt.set(tron.vault, Date.now());
  }
  await freezeTron(store, tron, prover);
  return applied;
}
