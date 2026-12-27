/**
 * Solana, a chain the ledger reaches through two others (docs/SOLANA.md in the
 * bridge repository).
 *
 * Deposits: the program posts each one as a Wormhole message; on Telos,
 * `solgateway` checks the guardians' signatures (13 of 19). Withdrawals: the
 * ledger's 32/32/32 `wdlog`, proved on NEAR by the NEAR signer
 * (contracts/near-signer: the NEAR vault's Telos client) and signed by NEAR's
 * MPC network; the program pays on that one signature.
 *
 * The route's vault is the program id; token and recipient are 32-byte
 * addresses (base58 on Solana, hex on Telos). Nothing here names a deployment:
 * the program is the withdrawal's own vault, and the NEAR signer is
 * `<PREFIX>_SIGNER` (`SOLANA_SIGNER`, `SOLANA_DEVNET_SIGNER`).
 */
import type { Span } from './antelope.ts';
import { toBase58 } from '../near/lightclient.ts';

export type SolanaChain = {
  /** Registry id, as `/v1/chains` and `/v1/transfers` name it. */
  id: string;
  name: string;
  network: 'mainnet' | 'devnet';
  /** The genesis hash, base58 as Solana prints it. */
  genesis: string;
  /** Its domain on the ledger: the first eight bytes of the genesis hash, big-endian. */
  domain: string;
  /** Prefix of its environment settings. */
  env: string;
  defaults: { rpc: string[] };
  /** Not measured yet but for one round trip (w:1643, 1 min 43 s); estimates. */
  deposit: { final: Span; sign: Span; prove: Span };
  withdrawal: { finalize: Span; sign: Span; release: Span };
};

/** Solana's finality (~13 s), the guardians' signatures, the relayer's round (15 s) and Telos. */
const DEPOSIT = { final: { min: 13, typical: 14, max: 30 }, sign: { min: 2, typical: 5, max: 60 }, prove: { min: 2, typical: 10, max: 60 } };
/** Telos final and indexed, the root and request on NEAR with MPC's signature, the relayer's release on Solana. */
const WITHDRAWAL = { finalize: { min: 2, typical: 10, max: 60 }, sign: { min: 15, typical: 60, max: 300 }, release: { min: 2, typical: 20, max: 60 } };

export const SOLANA_CHAINS: readonly SolanaChain[] = [
  {
    id: 'solana',
    name: 'Solana',
    network: 'mainnet',
    genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    domain: '4983630567019438759',
    env: 'SOLANA',
    defaults: { rpc: ['https://api.mainnet-beta.solana.com'] },
    deposit: DEPOSIT,
    withdrawal: WITHDRAWAL,
  },
  {
    id: 'solana-devnet',
    name: 'Solana devnet',
    network: 'devnet',
    genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    domain: '14869156783548279917',
    env: 'SOLANA_DEVNET',
    defaults: { rpc: ['https://api.devnet.solana.com'] },
    deposit: DEPOSIT,
    withdrawal: WITHDRAWAL,
  },
];

export const solanaByDomain = (domain: string): SolanaChain | undefined => SOLANA_CHAINS.find((c) => c.domain === domain);
export const solanaById = (id: string): SolanaChain | undefined => SOLANA_CHAINS.find((c) => c.id === id);

/** A 32-byte address as Solana writes it, from the ledger's hex. */
export const solanaAddress = (hex: string): string => toBase58(Buffer.from(hex.replace(/^0x/, ''), 'hex'));
