/**
 * The bridge's Solana program, read: its config and each asset's account, for
 * `/v1/chains`. Read only — what is sent to it is the relayer's and the
 * courier's (the bridge repository's src/solana).
 *
 * Accounts are program-derived addresses: sha256(seeds ‖ program ‖
 * "ProgramDerivedAddress"), the first off the ed25519 curve from bump 255 down.
 */
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha2';

import { jsonRpcAny } from '../net/fetchJson.ts';
import { fromBase58, toBase58 } from '../near/lightclient.ts';

/** SOL itself, as the program and the ledger name it. */
export const NATIVE_MINT = 'So11111111111111111111111111111111111111112';
/** The outflow meter's "no limit". */
export const UNLIMITED = (1n << 64n) - 1n;
const DAY = 86_400n;

function onCurve(b: Uint8Array): boolean {
  try {
    ed25519.ExtendedPoint.fromHex(b);
    return true;
  } catch {
    return false;
  }
}

/** `find_program_address`. */
export function pda(seeds: Uint8Array[], program: string): string {
  const id = fromBase58(program);
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(Buffer.concat([...seeds, Uint8Array.of(bump), id, Buffer.from('ProgramDerivedAddress')]));
    if (!onCurve(h)) return toBase58(h);
  }
  throw new Error(`no program address for these seeds under ${program}`);
}

const seed = (s: string) => Buffer.from(s);
export const configAddress = (program: string) => pda([seed('config')], program);
export const vaultAddress = (program: string) => pda([seed('vault')], program);
export const assetAddress = (program: string, mint: string) => pda([seed('asset'), fromBase58(mint)], program);

export type ProgramConfig = {
  operator: string;
  feeTo: string;
  domain: bigint;
  depositsPaused: boolean;
  withdrawalsPaused: boolean;
};

/** Config: kind 1, owner, guardian, operator, fee_to, domain, bridge, nonce, the two pauses, … */
export function decodeConfig(d: Buffer): ProgramConfig {
  if (d[0] !== 1) throw new Error("not the program's config");
  return {
    operator: toBase58(d.subarray(65, 97)),
    feeTo: toBase58(d.subarray(97, 129)),
    domain: d.readBigUInt64LE(129),
    depositsPaused: d[153] === 1,
    withdrawalsPaused: d[154] === 1,
  };
}

export type SolanaAsset = {
  mint: string;
  decimals: number;
  /** Raw units a canonical unit. */
  scale: bigint;
  /** Canonical units. */
  minDeposit: bigint;
  /** Canonical units; 0 is no cap. */
  cap: bigint;
  enabled: boolean;
  /** Canonical units a day; UNLIMITED is none. */
  perPeriod: bigint;
  available: bigint;
  updated: bigint;
  /** Raw units held for Telos. */
  held: bigint;
};

/** Asset: kind, mint, decimals, scale, min_deposit, cap, enabled, per_period, available, updated, held, bumps. */
export function decodeAsset(d: Buffer): SolanaAsset {
  return {
    mint: toBase58(d.subarray(1, 33)),
    decimals: d[33],
    scale: d.readBigUInt64LE(34),
    minDeposit: d.readBigUInt64LE(42),
    cap: d.readBigUInt64LE(50),
    enabled: d[58] === 1,
    perPeriod: d.readBigUInt64LE(59),
    available: d.readBigUInt64LE(67),
    updated: d.readBigInt64LE(75),
    held: d.readBigUInt64LE(83),
  };
}

/** What may leave today, canonical units, as `vault::spend` would count it now; null for no limit. */
export function outflowLeft(a: Pick<SolanaAsset, 'perPeriod' | 'available' | 'updated'>, nowSec: number): bigint | null {
  if (a.perPeriod === UNLIMITED) return null;
  const elapsed = BigInt(nowSec) > a.updated ? BigInt(nowSec) - a.updated : 0n;
  const topped = a.available + (a.perPeriod * elapsed) / DAY;
  return topped < a.perPeriod ? topped : a.perPeriod;
}

/** Several accounts' data at once (null where one does not exist). */
export async function accountsData(rpc: string[], addresses: string[]): Promise<(Buffer | null)[]> {
  const r = await jsonRpcAny(rpc, 'getMultipleAccounts', [addresses, { encoding: 'base64', commitment: 'confirmed' }]);
  return (r.value as ({ data: [string, string] } | null)[]).map((a) => (a ? Buffer.from(a.data[0], 'base64') : null));
}

export async function slot(rpc: string[]): Promise<number> {
  return Number(await jsonRpcAny(rpc, 'getSlot', [{ commitment: 'finalized' }]));
}

/** The program's config and the assets of these mints (null for one it does not list). */
export async function programState(rpc: string[], program: string, mints: string[]) {
  const [config, ...assets] = await accountsData(rpc, [configAddress(program), ...mints.map((m) => assetAddress(program, m))]);
  if (!config) throw new Error(`the Solana program ${program} is not initialized`);
  return { config: decodeConfig(config), assets: assets.map((a) => (a ? decodeAsset(a) : null)) };
}

// ---- the program's logs -------------------------------------------------------------------

export const KIND_DEPOSIT = 1;
export const KIND_VOIDED = 2;

/**
 * The `sol_log_data` lines the program wrote itself (not a program it called),
 * each as its fields: `[tag, …]`. A deposit or voided post is `[tag, payload,
 * index u64 LE]` (index u64::MAX for a ReEmit).
 */
export function programData(logs: string[], program: string): Buffer[][] {
  const stack: string[] = [];
  const out: Buffer[][] = [];
  for (const l of logs) {
    const invoke = l.match(/^Program (\w+) invoke \[\d+\]$/);
    if (invoke) {
      stack.push(invoke[1]);
      continue;
    }
    if (/^Program \w+ (success|failed)/.test(l)) {
      stack.pop();
      continue;
    }
    if (l.startsWith('Program data: ') && stack.at(-1) === program) {
      out.push(l.slice('Program data: '.length).split(' ').map((p) => Buffer.from(p, 'base64')));
    }
  }
  return out;
}

/** A deposit payload's fields (wormhole.rs `deposit_payload`, big-endian). */
export function decodeDepositPayload(p: Buffer) {
  if (p[0] !== KIND_DEPOSIT) throw new Error('not a deposit payload');
  const key = (at: number) => toBase58(p.subarray(at, at + 32));
  const memoLen = p.readUInt16BE(177);
  return {
    vault: key(1), token: key(33), from: key(65), raw: p.readBigUInt64BE(97), canonical: p.readBigUInt64BE(105),
    telosTo: p.readBigUInt64BE(113), nonce: p.readBigUInt64BE(121), refundTo: key(129), fillFee: p.readBigUInt64BE(161),
    filler: p.readBigUInt64BE(169), memo: p.subarray(179, 179 + memoLen),
  };
}

export const decodeVoidedPayload = (p: Buffer) => {
  if (p[0] !== KIND_VOIDED) throw new Error('not a voided payload');
  return { vault: toBase58(p.subarray(1, 33)), id: p.readBigUInt64BE(33) };
};

