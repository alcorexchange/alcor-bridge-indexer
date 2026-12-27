/**
 * Freezing a deposit or a void on a `wormhole` chain (Base): the VAA the
 * guardians signed for the vault's announcement, which `whgateway` takes as it
 * is. Nothing is proved from the chain's blocks — it has one sequencer and no
 * consensus to check (docs/BASE.md in the bridge repository).
 *
 * The announcer publishes every deposit twice, `safe` (201) and `finalized`
 * (1), and a void once at `finalized`; the vault can publish any of its old
 * messages again at `finalized` (`reannounce`), under whichever announcer it
 * has then. Every message about a transfer counts: the ones in its own
 * receipt, and the ones found later on the core (`notePublished`, from the
 * follower's scan). Which is frozen:
 *
 *   final    a `finalized` message whose block is at or below the chain's
 *            `finalized` head and whose VAA is out: the ledger always takes it
 *   safe     else a `safe` message at or below the `safe` head, for a deposit
 *            the route credits optimistically right now (`optimistic_max`, no
 *            confirmations owed): two minutes after the block
 *   neither  `NotYet`: asked again next poll, no incident, no backoff — a
 *            deposit waits ~20 min for finality as a matter of course; the
 *            follower files one after an hour
 *
 * Every VAA is checked against what was published — level and payload — before
 * it is stored (`fetchVaa`'s `expect`). A `safe` proof still open after
 * `SAFE_REFREEZE_AFTER` is frozen again from a `finalized` message
 * (`EvmFollower.finalizeSafeProofs`): a credit the ledger refused on `safe` —
 * its route lowered `optimistic_max` meanwhile — then goes through on finality.
 */

import { fetchVaa, signedBy, type Vaa } from '../../src/wormhole/vaa.ts';
import { activeExec, type Exec } from '../../src/evm/exec.ts';
import { TOPICS, type EvmChain } from '../../src/chains/evm.ts';
import { getTableRows } from '../../src/net/antelope.ts';
import { NotYet, type Frozen, type LogToFreeze } from '../../src/proof/prover.ts';
import type { IndexerConfig } from './config.ts';
import { fastVerdict, routeFor } from './fast.ts';

/** Wormhole's levels as the announcer sends them (AlcorWormholeAnnouncer.sol). */
export const LEVEL = { safe: 201, finalized: 1 } as const;

/** The vault's message kinds, its first byte. */
const KIND = { deposit: 1, void: 2 } as const;

/** How long a `safe` proof may stay open before it is replaced by the `finalized` one, seconds. */
export const SAFE_REFREEZE_AFTER = Number(process.env.WORMHOLE_SAFE_REFREEZE_AFTER ?? 900);

/** One announcement, as the core logged it: by which announcer, in which block. */
export type Announced = { sequence: bigint; level: number; payload: Buffer; emitter: string; block: number };

/** What a deposit message says, as far as choosing a level needs: token, amount, nonce. */
export type DepositMessage = { vault: string; token: string; canonical: bigint; nonce: bigint };

/**
 * `kind 1 | vault 20 | token 20 | from 20 | raw 16 | canonical 8 | telos_to 8 | nonce 8 | …`
 * (AlcorVault `_announceDeposit`).
 */
export function decodeDepositMessage(p: Buffer): DepositMessage {
  if (p[0] !== KIND.deposit || p.length < 139) throw new Error('not a deposit message');
  return {
    vault: '0x' + p.subarray(1, 21).toString('hex'),
    token: '0x' + p.subarray(21, 41).toString('hex'),
    canonical: p.readBigUInt64BE(77),
    nonce: p.readBigUInt64BE(93),
  };
}

/** `kind 2 | vault 20 | id 8`. */
export function decodeVoidMessage(p: Buffer): { vault: string; id: bigint } {
  if (p[0] !== KIND.void || p.length !== 29) throw new Error('not a voided-withdrawal message');
  return { vault: '0x' + p.subarray(1, 21).toString('hex'), id: p.readBigUInt64BE(21) };
}

/**
 * Which transfer a message is about: `deposit` with its nonce, `void` with its
 * withdrawal id — both exact, as decimal strings — or null for one that is no
 * message of `vault`'s.
 */
export function aboutOf(payload: Buffer, vault: string): { kind: 'deposit' | 'void'; ref: string } | null {
  try {
    if (payload[0] === KIND.deposit) {
      const d = decodeDepositMessage(payload);
      return d.vault === vault.toLowerCase() ? { kind: 'deposit', ref: d.nonce.toString() } : null;
    }
    const v = decodeVoidMessage(payload);
    return v.vault === vault.toLowerCase() ? { kind: 'void', ref: v.id.toString() } : null;
  } catch {
    return null;
  }
}

const word = (data: string, i: number) => BigInt('0x' + data.slice(2 + 64 * i, 2 + 64 * (i + 1)));
/** An address as the core's indexed `sender` topic writes it. */
export const senderTopic = (address: string) => '0x' + address.toLowerCase().replace(/^0x/, '').padStart(64, '0');

type CoreLog = { address: string; topics: string[]; data: string; blockNumber?: string };

/**
 * `LogMessagePublished(address indexed sender, uint64 sequence, uint32 nonce,
 * bytes payload, uint8 consistencyLevel)` from the core, sent by one of
 * `announcers`; null for any other log.
 */
export function publishedBy(l: CoreLog, core: string, announcers: string[], block: number): Announced | null {
  if (l.address.toLowerCase() !== core.toLowerCase() || l.topics[0]?.toLowerCase() !== TOPICS.messagePublished) return null;
  const sender = l.topics[1]?.toLowerCase();
  if (!sender || !announcers.some((a) => senderTopic(a) === sender)) return null;
  const at = Number(word(l.data, 2)) * 2 + 2;
  const len = Number(BigInt('0x' + l.data.slice(at, at + 64)));
  return {
    sequence: word(l.data, 0),
    level: Number(word(l.data, 3)),
    payload: Buffer.from(l.data.slice(at + 64, at + 64 + 2 * len), 'hex'),
    emitter: sender.slice(2),
    block,
  };
}

/** The announcers' messages in a receipt. */
export function announcedIn(receipt: { blockNumber: string; logs: CoreLog[] }, core: string, announcers: string[]): Announced[] {
  const block = Number(BigInt(receipt.blockNumber));
  return receipt.logs.map((l) => publishedBy(l, core, announcers, block)).filter((m): m is Announced => m !== null);
}

const sameMessage = (a: Announced, b: Announced) => a.emitter === b.emitter && a.sequence === b.sequence;

/** What the prover reads of a chain: an EVM `wormhole` chain's registry entry, or Tron's (tronVault.ts). */
export type WormholeSource = Pick<EvmChain, 'id' | 'chainId' | 'vault' | 'wormhole'>;

/** A guardian set's keys (20 bytes hex, in order) if the gateway holds it and still takes it, else null. */
export type Guardians = (index: number) => Promise<string[] | null>;

/**
 * The guardian sets `gateway` holds (`gsets`): a set it takes is current
 * (`expires` 0) or not yet expired. Read again after five minutes, so a set the
 * keeper just installed is seen soon.
 */
export function gatewaySets(cfg: IndexerConfig, gateway: string): Guardians {
  let read: { at: number; rows: { index: number; keys: string[]; expires: number }[] } | null = null;
  return async (index) => {
    if (!read || Date.now() - read.at > 5 * 60_000 || !read.rows.some((r) => r.index === index)) {
      const rows = await getTableRows<{ index: number; keys: string[]; expires: number }>(cfg.savanna, { code: gateway, scope: gateway, table: 'gsets', limit: 100 });
      read = { at: Date.now(), rows: rows.map((r) => ({ index: Number(r.index), keys: r.keys.map((k) => String(k).toLowerCase()), expires: Number(r.expires) })) };
    }
    const row = read.rows.find((r) => r.index === index);
    if (!row) return null;
    return row.expires === 0 || row.expires > Date.now() / 1000 ? row.keys : null;
  };
}

export class WormholeProver {
  private cfg: IndexerConfig;
  private chain: WormholeSource;
  /** This chain's gateway on Telos, which the frozen action names. */
  private gateway: string;
  private exec: Exec;
  private wormhole: NonNullable<EvmChain['wormhole']> & { announcer: string };
  /** The chain's `safe` and `finalized` heads, as of the last `matureBelow`. */
  private safe = -1;
  private finalized = -1;
  /** Each log's messages from its own receipt, read once per transaction. */
  private seen = new Map<string, { tx: string; messages: Announced[] }>();
  /** Messages found later on the core — republished, or from a former announcer — by transfer key. */
  private later = new Map<string, Announced[]>();

  /** The keys of a guardian set the gateway holds and still takes, or null: read from the gateway, a stub in tests. */
  private guardians: Guardians;

  constructor(cfg: IndexerConfig, chain: WormholeSource, gateway: string, exec: Exec = activeExec, guardians?: Guardians) {
    if (!chain.wormhole?.announcer || !chain.vault) {
      throw new Error(`${chain.id}: a wormhole chain needs its vault and the vault's announcer in the registry`);
    }
    this.cfg = cfg;
    this.chain = chain;
    this.gateway = gateway;
    this.exec = exec;
    this.wormhole = { ...chain.wormhole, announcer: chain.wormhole.announcer };
    this.guardians = guardians ?? gatewaySets(cfg, gateway);
  }

  /** Every announcer whose messages count: the current one, then any retired one still accepted. */
  get announcers(): string[] {
    return [this.wormhole.announcer, ...(this.wormhole.formerAnnouncers ?? [])].map((a) => a.toLowerCase());
  }

  get core(): string {
    return this.wormhole.core;
  }

  /**
   * The chain's `safe` head: the earliest any message can be signed. The
   * `finalized` head is kept beside it. An endpoint without the `safe` tag
   * answers for `finalized` alone.
   */
  async matureBelow(_head?: number): Promise<number> {
    const tag = async (t: string) => Number(BigInt((await this.exec.rpc('eth_getBlockByNumber', [t, false])).number));
    this.finalized = await tag('finalized');
    this.safe = await tag('safe').catch(() => this.finalized);
    return Math.max(this.safe, this.finalized);
  }

  /** A message about transfer `key` found on the core outside its receipt (EvmFollower's scan). */
  notePublished(key: string, m: Announced): void {
    const list = this.later.get(key) ?? [];
    if (list.some((x) => sameMessage(x, m))) return;
    list.push(m);
    this.later.set(key, list);
    if (this.later.size > 4_096) this.later.delete(this.later.keys().next().value!);
  }

  async freeze(p: LogToFreeze): Promise<Frozen> {
    const { own, later } = await this.messagesOf(p);
    if (!own.length && !later.length) throw new Error(`no announcement of ${p.key} in ${p.tx} or found since`);
    // Published again means what was published first did not land — its set
    // expired, the guardians never signed, its announcer was dropped — so only
    // the repeats count from then on, newest first.
    const messages = later.length ? [...later].reverse() : own;

    // Final first: any finalized message whose block is final, newest last.
    for (const m of messages.filter((x) => x.level === LEVEL.finalized && x.block <= this.finalized)) {
      const vaa = await this.fetch(m);
      if (vaa) return this.frozen(p, m, vaa, 'finalized');
    }

    // Then safe, for a deposit the route takes optimistically now — also when
    // the block is final and its finalized VAA is missing.
    if (p.kind === 'deposit') {
      for (const m of messages.filter((x) => x.level === LEVEL.safe && x.block <= this.safe)) {
        const d = decodeDepositMessage(m.payload);
        const verdict = fastVerdict(await routeFor(this.cfg, d.token, String(this.chain.chainId)), d.canonical, 0);
        if (!verdict.offered || verdict.left > 0) break;
        const vaa = await this.fetch(m);
        if (vaa) return this.frozen(p, m, vaa, 'safe');
      }
    }

    const block = Math.min(...messages.map((m) => m.block));
    if (block <= this.finalized) {
      // Final and unsigned: what `reannounce` is for, if it stays so.
      const final = messages.find((m) => m.level === LEVEL.finalized) ?? messages[0]!;
      throw new NotYet(
        `block ${block} is final and the guardians have not signed its message; if this lasts, ` +
          `anyone can have it published again: reannounce(0x${final.payload.toString('hex')}) on the vault ${this.chain.vault}`,
      );
    }
    throw new NotYet(`block ${block} is not final yet (final up to ${this.finalized}, safe up to ${this.safe})`);
  }

  /** The VAA for one message, checked against what was published and signed as the gateway will check it. */
  private fetch(m: Announced): Promise<Vaa | null> {
    return fetchVaa(this.wormhole.rest, this.wormhole.chainId, m.emitter, m.sequence, { consistency: m.level, payload: m.payload }, async (vaa) => {
      const keys = await this.guardians(vaa.guardianSet);
      return keys ? signedBy(vaa, keys) : `guardian set ${vaa.guardianSet} is not one ${this.gateway} holds and takes`;
    });
  }

  /**
   * The transfer's messages: from its own receipt — read once per transaction,
   * so a deposit that moved to another transaction is read again — and any found on the core since.
   */
  private async messagesOf(p: LogToFreeze): Promise<{ own: Announced[]; later: Announced[] }> {
    let known = this.seen.get(p.key);
    if (!known || known.tx !== p.tx) {
      const receipt = await this.exec.rpc('eth_getTransactionReceipt', [p.tx]);
      if (!receipt) throw new Error(`no receipt for ${p.tx}`);
      const mine = announcedIn(receipt, this.wormhole.core, this.announcers).filter((m) => {
        const about = aboutOf(m.payload, this.chain.vault!);
        return about !== null && about.kind === p.kind && about.ref === String(p.ref);
      });
      known = { tx: p.tx, messages: mine };
      this.seen.set(p.key, known);
      if (this.seen.size > 2_048) this.seen.delete(this.seen.keys().next().value!);
    }
    const later = (this.later.get(p.key) ?? []).filter((m) => !known!.messages.some((x) => sameMessage(x, m)));
    return { own: known.messages, later };
  }

  private frozen(p: LogToFreeze, m: Announced, vaa: Vaa, level: 'safe' | 'finalized'): Frozen {
    this.seen.delete(p.key);
    this.later.delete(p.key);
    const signedBy = `${vaa.signatures} guardians of set ${vaa.guardianSet}`;
    return {
      blockNumber: m.block,
      signedBy,
      body: JSON.stringify({
        kind: p.kind,
        strategy: 'wormhole',
        level,
        blockNumber: m.block,
        emitter: m.emitter,
        sequence: vaa.sequence.toString(),
        guardianSet: vaa.guardianSet,
        signedBy,
        // payer, vaa: `whgateway::credit` / `voided`
        gateway: [this.gateway, vaa.bytes.toString('hex')],
      }),
    };
  }
}
