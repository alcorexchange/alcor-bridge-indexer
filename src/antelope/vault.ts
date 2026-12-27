/**
 * A Telos withdrawal as the far side sees it, on WAX, XPR and Vaulta alike:
 * `waxvault` pays a `wdlog` folded into a root its light client holds. What
 * the relayers that release check before and after a push, and what
 * `/v1/proofs` reads to build the same push for anyone else.
 */
import { PublicKey } from '@wharfkit/antelope';

import { antelopeRpc, getInfo, getTableRows, type RpcEndpoints } from '../net/antelope.ts';
import { uint64ToName } from '../proof/pack.ts';
import type { ActionTrace } from '../savanna/traces.ts';

/** A log's first field: a deposit's nonce, a withdrawal's id. */
export const firstField = (dataHex: string): string => Buffer.from(dataHex, 'hex').readBigUInt64LE(0).toString();

/** The trace of withdrawal `id`'s `wdlog`: what a release proof folds. */
export const isWdlog = (bridge: string, id: string) => (t: ActionTrace): boolean =>
  t.account === bridge && t.receiver === bridge && t.name === 'wdlog' && Boolean(t.receipt) && firstField(t.data) === id;

/** Checks the Antelope shape: id 8, domain 8, vault 1+8, token 1+16, recipient 1+8, amount 8, deadline 8. */
function antelopeShaped(dataHex: string): Buffer {
  const d = Buffer.from(dataHex, 'hex');
  if (d.length < 67 || d[16] !== 8 || d[25] !== 16 || d[42] !== 8) throw new Error('not an Antelope-shaped wdlog');
  return d;
}

/** `deadline` from a packed Antelope-shaped `wdlog`. */
export const wdlogDeadline = (dataHex: string): number => Number(antelopeShaped(dataHex).readBigUInt64LE(59));

/** The vault a packed Antelope-shaped `wdlog` names: the only one that pays it. */
export const wdlogVault = (dataHex: string): string => uint64ToName(antelopeShaped(dataHex).readBigUInt64LE(17));

/**
 * What a withdrawal is delivered with at chain time `now`: paid up to its
 * deadline, retired after it so Telos refunds it — the vault's own test,
 * `current_time_point() <= deadline` for `release`.
 */
export const releaseOrExpire = (now: number, deadline: number): 'release' | 'expire' => (now > deadline ? 'expire' : 'release');

/** One table row by its primary key, or undefined. */
export async function rowAt(chain: RpcEndpoints, code: string, scope: string, table: string, key: string): Promise<any> {
  const page = await antelopeRpc(chain, '/v1/chain/get_table_rows', {
    json: true, code, scope, table, lower_bound: key, upper_bound: key, limit: 1,
  });
  return page.rows[0];
}

/** The vault's own record: withdrawal `id` is settled, paid or expired. */
export async function vaultSettled(chain: RpcEndpoints, vault: string, id: string): Promise<boolean> {
  const n = BigInt(id);
  const row = await rowAt(chain, vault, vault, 'settled', (n >> 6n).toString());
  return row !== undefined && (BigInt(row.bits) & (1n << (n & 63n))) !== 0n;
}

/** A light client's proved block (waxlightcl, telosclient: both a `blocks` table keyed by number). */
export async function lightClientHolds(chain: RpcEndpoints, lightClient: string, block: number): Promise<boolean> {
  return (await rowAt(chain, lightClient, lightClient, 'blocks', String(block))) !== undefined;
}

/** A legacy light client's `setfloor`: the fewest signers it takes, whatever its threshold says. 0 when never set. */
export async function signerFloor(chain: RpcEndpoints, lightClient: string): Promise<number> {
  const [row] = await getTableRows<{ min_signers: number }>(chain, { code: lightClient, table: 'settings' });
  return row?.min_signers ?? 0;
}

/** 2/3+1 of the seats, never below the floor: `signer_threshold`, as waxlightcl and telosclient count. */
export const signerThreshold = (seats: number, floor: number): number => Math.max(Math.floor((seats * 2) / 3) + 1, floor);

/** What a `telosclient` holds: its proposer policy version, the keys, and how many distinct signers a proof needs. */
export type TelosClientPolicy = { version: number; keys: Set<string>; need: number };

export async function telosClientPolicy(chain: RpcEndpoints, lightClient: string): Promise<TelosClientPolicy> {
  const rows = await getTableRows(chain, { code: lightClient, table: 'policy' });
  if (!rows.length) throw new Error(`${lightClient} is not bootstrapped; run setpolicy`);
  const keys = new Set<string>(rows[0].producers.map((p: any) => PublicKey.from(p.authority[1].keys[0].key).toString()));
  // Seats, not keys: the contract's threshold (see headerChainProof), under its floor.
  const need = signerThreshold(rows[0].producers.length, await signerFloor(chain, lightClient));
  if (need > keys.size) throw new Error(`${lightClient} takes ${need} signers but its policy has ${keys.size} keys: lower its floor`);
  return { version: rows[0].version, keys, need };
}

/** A chain's own clock, the one its contracts check deadlines against. Unix seconds. */
export async function chainTime(chain: RpcEndpoints): Promise<number> {
  return Date.parse(`${(await getInfo(chain)).head_block_time}Z`) / 1000;
}
