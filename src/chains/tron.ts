/**
 * Tron (docs/TRON.md in the bridge repository).
 *
 * Deposits: as Base's — the vault hands each deposit and each voided
 * withdrawal to its announcer (TronWormholeAnnouncer), which publishes it on
 * Wormhole's core once, at finality; the guardians sign it once its block is
 * solid (19 of the 27 SRs built on it) and `whgateway` on the Tron gateway
 * account checks 13 of their signatures. Credited under the vault's own nonce.
 * The fallback, not deployed: `tronlightclnt` + `trongateway` prove the vault's
 * `reannounce` of the same message from Tron's own consensus.
 *
 * Withdrawals: as Solana's — the ledger's `wdlog`, here in the EVM 20/20/20
 * shape, proved on NEAR by the NEAR signer and signed by NEAR's MPC; the vault's
 * releaser (AlcorSignedWithdrawals) pays on that one signature.
 *
 * On the ledger a Tron address is its 20 bytes (`0x…`), without the 0x41 that
 * starts it on the wire; people write it base58check (`T…`).
 */
import { createHash } from 'node:crypto';

import type { Span } from './antelope.ts';
import { fromBase58, toBase58 } from '../near/lightclient.ts';
import { WORMHOLE_REST } from '../wormhole/vaa.ts';

export type TronChain = {
  /** Registry id, as `/v1/chains` and `/v1/transfers` name it. */
  id: string;
  name: string;
  network: 'mainnet';
  /** Its domain on the ledger: TVM's `block.chainid`, the last four bytes of the genesis block id. */
  domain: string;
  /** Prefix of its environment settings. */
  env: string;
  defaults: { api: string[] };
  /** Wormhole on Tron: its chain id there, its core (20 bytes hex), where VAAs are fetched. */
  wormhole: { chainId: number; core: string; rest: readonly string[] };
  deposit: { final: Span; prove: Span };
  withdrawal: { finalize: Span; sign: Span; release: Span };
};

/** 19 blocks of 3 s on top; then the guardians' VAA (11 s measured 2026-12-04), the indexer's round and `close`. */
const DEPOSIT = { final: { min: 57, typical: 60, max: 120 }, prove: { min: 8, typical: 25, max: 120 } };
/** Telos final and indexed, the root and request on NEAR with MPC's signature, the relayer's release on Tron. */
const WITHDRAWAL = { finalize: { min: 2, typical: 10, max: 60 }, sign: { min: 15, typical: 60, max: 300 }, release: { min: 3, typical: 10, max: 60 } };

export const TRON_CHAINS: readonly TronChain[] = [
  {
    id: 'tron',
    name: 'Tron',
    network: 'mainnet',
    domain: '728126428',
    env: 'TRON',
    defaults: { api: ['https://tron-rpc.publicnode.com'] },
    // Wormhole's core on Tron, TFfcfVDaHZNUYZ1nAv3oqgiPeSqpDEUzzD; message fee 0 (2026-12-04).
    wormhole: { chainId: 70, core: '0x3e7d05181025c985603960e6b2f7008f98b95659', rest: WORMHOLE_REST.mainnet },
    deposit: DEPOSIT,
    withdrawal: WITHDRAWAL,
  },
];

export const tronByDomain = (domain: string): TronChain | undefined => TRON_CHAINS.find((c) => c.domain === domain);
export const tronById = (id: string): TronChain | undefined => TRON_CHAINS.find((c) => c.id === id);

const checksum = (b: Uint8Array) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest().subarray(0, 4);

/** A ledger address (20 bytes hex) as Tron writes it: base58check over 0x41 ‖ the 20 bytes. */
export function tronAddress(hex: string): string {
  const raw = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  if (raw.length !== 20) throw new Error(`a Tron address is 20 bytes on the ledger, got ${raw.length}`);
  const payload = Buffer.concat([Buffer.from([0x41]), raw]);
  return toBase58(Buffer.concat([payload, checksum(payload)]));
}

/** A `T…` address as the ledger keeps it: its 20 bytes, `0x` hex. Refuses a bad checksum or another prefix. */
export function tronHex(base58: string): string {
  const b = fromBase58(base58);
  if (b.length !== 25 || b[0] !== 0x41) throw new Error(`${base58} is not a Tron mainnet address`);
  if (!checksum(b.subarray(0, 21)).equals(b.subarray(21))) throw new Error(`${base58}: bad checksum`);
  return `0x${b.subarray(1, 21).toString('hex')}`;
}
