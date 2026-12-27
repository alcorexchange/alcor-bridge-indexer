/**
 * TON, a chain the ledger reaches that is neither EVM nor Antelope (docs/TON.md
 * in the bridge repository).
 *
 * Deposits: an outbound external message of the vault (its log), proved on
 * Telos by the TON relayer against a masterchain block `tonlightclnt` accepted —
 * more than two thirds of the main validators' weight finalized it. Withdrawals:
 * the ledger's 32/32/32 `wdlog`, folded to a Telos finality root by the vault's
 * own Telos client, released by whoever sends `Release` (the user's wallet).
 *
 * Every TON account is its 256-bit basechain address on Telos (workchain 0,
 * nothing hashed): the vault, each jetton master (32 zero bytes for TON), each
 * recipient. `<PREFIX>_TONCENTER` (or the network's default with
 * `<PREFIX>_ON=1`) turns a chain on.
 */
import type { Span } from './antelope.ts';

export type TonChain = {
  /** Registry id, as `/v1/chains` and `/v1/transfers` name it. */
  id: string;
  name: string;
  network: 'mainnet' | 'testnet';
  /** The zero state's root hash, hex (ton.org's global config, base64 there). */
  zeroState: string;
  /** Its domain on the ledger: the first eight bytes of the zero state's root hash, big-endian. */
  domain: string;
  /** Prefix of its environment settings. */
  env: string;
  defaults: { toncenter: string };
  deposit: { final: Span; prove: Span };
  withdrawal: { finalize: Span; release: Span };
};

const domainOfRoot = (hex: string) => BigInt('0x' + hex.slice(0, 16)).toString();

/** A deposit is final with its masterchain block (~1 s); the relayer then puts in a head and the proof. */
const deposit = { final: { min: 1, typical: 3, max: 10 }, prove: { min: 5, typical: 15, max: 60 } };
/** Telos finalizes in a second or two; the release is the wallet's own TON messages. */
const withdrawal = { finalize: { min: 1, typical: 2, max: 5 }, release: { min: 5, typical: 15, max: 120 } };

export const TON_CHAINS: readonly TonChain[] = [
  {
    id: 'ton',
    name: 'TON',
    network: 'mainnet',
    zeroState: '17a3a92992aabea785a7a090985a265cd31f323d849da51239737e321fb05569',
    domain: domainOfRoot('17a3a92992aabea785a7a090985a265cd31f323d849da51239737e321fb05569'),
    env: 'TON',
    defaults: { toncenter: 'https://toncenter.com/api' },
    deposit,
    withdrawal,
  },
  {
    id: 'ton-testnet',
    name: 'TON testnet',
    network: 'testnet',
    zeroState: '823f81f306ff02694f935cf5021548e3ce2b86b529812af6a12148879e95a128',
    domain: domainOfRoot('823f81f306ff02694f935cf5021548e3ce2b86b529812af6a12148879e95a128'),
    env: 'TON_TESTNET',
    defaults: { toncenter: 'https://testnet.toncenter.com/api' },
    deposit,
    withdrawal,
  },
];

export const tonByDomain = (domain: string | null | undefined) =>
  domain === null || domain === undefined ? undefined : TON_CHAINS.find((c) => c.domain === String(domain));

export const tonById = (id: string | null | undefined) => TON_CHAINS.find((c) => c.id === id);

/** A TON address on Telos and in memos: `0x` and the 64 hex digits of the basechain account. */
export const TON_ADDRESS = '^0x[0-9a-fA-F]{64}$';
