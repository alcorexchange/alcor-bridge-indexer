/**
 * What the TON vault holds, read through its get-methods (Vault.tolk): its
 * configuration, each listed asset, and the Telos client inside it (the
 * generation it seats, the keys it knows, the roots it trusts).
 *
 * A certificate verifies only with every signer's key: the vault holds those of
 * the policies it installed, and a `SubmitRoot` brings the rest itself, each
 * with its proof of possession from Telos's `regfinkey` history. The vault
 * checks them there and keeps none — a stored one could be anyone's, and enough
 * would fill its cells (light-client review 2026-11-04, TON-1).
 */
import { Cell } from '@ton/core';

import { tonNumber, type Toncenter } from './toncenter.ts';

/** Vault.tolk's `Err.UnknownAsset`: what `asset(token)` throws for a token it does not list. */
const UNKNOWN_ASSET = 411;

type Item = [string, any];
const num = (i: Item | undefined): bigint => {
  if (!i || i[0] !== 'num') throw new Error(`ton: expected a number on the stack, got ${i?.[0]}`);
  return tonNumber(i[1]);
};
/** toncenter's v2 spells a TVM null as an empty list. */
const isNull = (i: Item) => i[0] === 'null' || i[1] === null || (i[0] === 'list' && Array.isArray(i[1]?.elements) && i[1].elements.length === 0);
/** An address the getter returned as a slice, raw (`0:<hex>`), or null for addr_none / a null. */
function address(i: Item | undefined): string | null {
  if (!i || isNull(i)) return null;
  if (i[0] !== 'cell' && i[0] !== 'slice') throw new Error(`ton: expected an address on the stack, got ${i[0]}`);
  const a = Cell.fromBoc(Buffer.from(i[1].bytes, 'base64'))[0].beginParse().loadMaybeAddress();
  return a ? a.toRawString() : null;
}

/** One asset the vault lists, in the ledger's canonical units (`scale` raw units each). */
export type TonVaultAsset = {
  /** The jetton master's basechain address, hex; 64 zeros for TON: the route's `ext_token` on Telos. */
  token: string;
  /** The vault's own jetton wallet (`0:<hex>`), null for TON. */
  wallet: string | null;
  scale: bigint;
  minDeposit: bigint;
  /** 0 = no cap. */
  cap: bigint;
  /** Paid out per 24 hours, canonical; 0 = no limit. */
  perPeriod: bigint;
  spent: bigint;
  periodStart: number;
  enabled: boolean;
  /** Raw units locked for Telos. */
  held: bigint;
};

/** `asset(token)`, or null when the vault does not list it. */
export async function tonVaultAsset(center: Toncenter, vault: string, token: string): Promise<TonVaultAsset | null> {
  const r = await center.run(vault, 'asset', [BigInt('0x' + token)]);
  if (r.exitCode === UNKNOWN_ASSET) return null;
  if (r.exitCode !== 0 && r.exitCode !== 1) throw new Error(`ton: ${vault}.asset exited ${r.exitCode}`);
  const s = r.stack;
  return {
    token, wallet: address(s[0]), scale: num(s[1]), minDeposit: num(s[2]), cap: num(s[3]), perPeriod: num(s[4]),
    spent: num(s[5]), periodStart: Number(num(s[6])), enabled: num(s[7]) !== 0n, held: num(s[8]),
  };
}

export type TonVaultState = {
  vault: string;
  owner: string | null;
  domain: string;
  nextNonce: bigint;
  depositsPaused: boolean;
  withdrawalsPaused: boolean;
  /** The assets asked for that the vault lists. */
  assets: TonVaultAsset[];
  /** The Telos client inside the vault. */
  client: { generation: number; threshold: bigint; totalWeight: bigint };
};

/** The vault's state, for the tokens the ledger routes to it (the vault keeps no list a getter returns). */
export async function tonVaultState(center: Toncenter, vault: string, tokens: string[]): Promise<TonVaultState> {
  const storage = await center.run(vault, 'storage');
  if (storage.exitCode !== 0 && storage.exitCode !== 1) throw new Error(`ton: ${vault}.storage exited ${storage.exitCode}`);
  // Storage, field by field: owner, guardian, domain, bridge, nextNonce, depositsPaused, withdrawalsPaused, …
  const s = storage.stack;
  const client = await center.run(vault, 'client');
  const assets: TonVaultAsset[] = [];
  for (const t of tokens) {
    const a = await tonVaultAsset(center, vault, t);
    if (a) assets.push(a);
  }
  return {
    vault, owner: address(s[0]), domain: num(s[2]).toString(), nextNonce: num(s[4]), depositsPaused: num(s[5]) !== 0n, withdrawalsPaused: num(s[6]) !== 0n,
    assets,
    client: { generation: Number(num(client.stack[0])), threshold: num(client.stack[1]), totalWeight: num(client.stack[2]) },
  };
}

const bool = async (p: Promise<{ exitCode: number; stack: Item[] }>) => num((await p).stack[0]) !== 0n;

/** Whether the vault's Telos client knows a key, by its id: keccak256 of the 96 raw bytes, hex. */
export const knowsKey = (center: Toncenter, vault: string, keyIdHex: string) =>
  bool(center.run(vault, 'knowsKey', [BigInt('0x' + keyIdHex.replace(/^0x/, ''))]));

/** A key's seat on the vault's Telos client, by its id: (generation, weight), (0, 0) for none. */
export async function seatOf(center: Toncenter, vault: string, keyIdHex: string): Promise<{ generation: number; weight: bigint }> {
  const r = await center.run(vault, 'seatOf', [BigInt('0x' + keyIdHex.replace(/^0x/, ''))]);
  if (r.exitCode !== 0) throw new Error(`ton: ${vault}.seatOf exited ${r.exitCode}`);
  return { generation: Number(num(r.stack[0])), weight: num(r.stack[1]) };
}

/** Whether the vault's Telos client trusts a finality-tree root (hex). */
export const isTrusted = (center: Toncenter, vault: string, rootHex: string) =>
  bool(center.run(vault, 'isTrusted', [BigInt('0x' + rootHex.replace(/^0x/, ''))]));

/** What TON lets an account's state hold, in cells (ConfigParam 43 `max_acc_state_cells`, mainnet and testnet). */
export const TON_MAX_STATE_CELLS = 65_536;

/**
 * The distinct cells of an account's code and data, as the state limit counts
 * them: the vault's grows with every withdrawal settled until the owner prunes
 * them (Vault.tolk `PruneSettled`). 0 for an account with no state.
 */
export async function tonStateCells(center: Toncenter, address: string): Promise<number> {
  const r = await center.v2('getAddressInformation', { address });
  if (r.state !== 'active') return 0;
  const seen = new Set<string>();
  const pending = [r.code, r.data].filter(Boolean).map((b: string) => Cell.fromBoc(Buffer.from(b, 'base64'))[0]);
  while (pending.length) {
    const c = pending.pop()!;
    const h = c.hash().toString('hex');
    if (seen.has(h)) continue;
    seen.add(h);
    pending.push(...c.refs);
  }
  return seen.size;
}
