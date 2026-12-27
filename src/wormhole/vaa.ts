/**
 * Wormhole VAAs as every route that takes them reads them: Solana's program
 * (solgateway) and an EVM vault's announcer (whgateway, Base).
 *
 * A VAA: version 1 ‖ guardian set u32 ‖ n ‖ n × (index, r, s, v) ‖ body; the
 * body: timestamp u32 ‖ nonce u32 ‖ emitter chain u16 ‖ emitter 32 ‖ sequence
 * u64 ‖ consistency u8 ‖ payload. Big-endian. What the signatures mean is the
 * gateway's to check (include/alcor/wormhole.hpp in the bridge repository);
 * this takes them apart, fetches them, and checks them the same way before one
 * is stored (`signedBy`): a quorum of the set, each guardian once, in order.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';

/** Where VAAs are fetched: Wormholescan, then guardians' public REST, each `/v1/signed_vaa/<chain>/<emitter>/<seq>`. */
export const WORMHOLE_REST = {
  mainnet: ['https://api.wormholescan.io', 'https://wormhole-v2-mainnet-api.mcf.rocks', 'https://wormhole-v2-mainnet-api.chainlayer.network'],
  testnet: ['https://api.testnet.wormholescan.io'],
} as const;

export type Vaa = {
  bytes: Buffer;
  guardianSet: number;
  signatures: number;
  timestamp: number;
  emitterChain: number;
  emitter: string;
  sequence: bigint;
  consistency: number;
  payload: Buffer;
};

export function parseVaa(bytes: Buffer): Vaa {
  if (bytes[0] !== 1) throw new Error(`VAA version ${bytes[0]}`);
  const n = bytes[5];
  const body = bytes.subarray(6 + 66 * n);
  if (body.length < 51) throw new Error('a VAA body is at least 51 bytes');
  return {
    bytes,
    guardianSet: bytes.readUInt32BE(1),
    signatures: n,
    timestamp: body.readUInt32BE(0),
    emitterChain: body.readUInt16BE(8),
    emitter: body.subarray(10, 42).toString('hex'),
    sequence: body.readBigUInt64BE(42),
    consistency: body[50],
    payload: body.subarray(51),
  };
}

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return 'an endpoint';
  }
};

/**
 * Why `vaa`'s signatures do not carry it under the guardian set `keys` (20-byte
 * addresses, hex, in the set's order), or null when they do — as the gateway
 * checks them (wormhole.hpp `verify`): at least two thirds plus one of the set,
 * indices strictly rising and inside it, each signature recovering to the
 * guardian at its index, over keccak256(keccak256(body)).
 */
export function signedBy(vaa: Vaa, keys: string[]): string | null {
  const n = vaa.signatures;
  const quorum = Math.floor((keys.length * 2) / 3) + 1;
  if (n < quorum) return `${n} signatures, the set's quorum is ${quorum} of ${keys.length}`;
  const body = vaa.bytes.subarray(6 + 66 * n);
  const digest = keccak_256(keccak_256(body));
  let last = -1;
  for (let i = 0; i < n; i++) {
    const at = 6 + 66 * i;
    const index = vaa.bytes[at]!;
    if (index <= last) return `signature ${i}: guardian ${index} after ${last}`;
    if (index >= keys.length) return `signature ${i}: guardian ${index} is outside a set of ${keys.length}`;
    last = index;
    const v = vaa.bytes[at + 65]!;
    if (v > 3) return `signature ${i}: recovery id ${v}`;
    let address: string;
    try {
      const sig = secp256k1.Signature.fromCompact(vaa.bytes.subarray(at + 1, at + 65)).addRecoveryBit(v);
      const pub = sig.recoverPublicKey(digest).toRawBytes(false);
      address = Buffer.from(keccak_256(pub.subarray(1))).subarray(12).toString('hex');
    } catch {
      return `signature ${i}: does not recover`;
    }
    if (address !== keys[index]!.toLowerCase().replace(/^0x/, '')) return `signature ${i}: not guardian ${index}'s`;
  }
  return null;
}

/** What the caller saw published, for a VAA to be checked against: its level and its payload. */
export type Expected = { consistency: number; payload: Buffer };

/**
 * The signed VAA for (chain, emitter, sequence), or null while no endpoint has
 * it (the guardians have not signed it yet, or never will). An error only when
 * no endpoint answered at all.
 *
 * With `expect`, an answer whose level or payload is not what was published is
 * an endpoint's fault, like a wrong sequence: the next endpoint is asked. With `verify`, so is one whose
 * signatures it refuses. The gateway checks
 * the signatures either way; this keeps a bad answer from being stored as the proof.
 */
export async function fetchVaa(
  rest: readonly string[], chain: number, emitter: string, sequence: bigint, expect?: Expected,
  verify?: (vaa: Vaa) => Promise<string | null>,
): Promise<Vaa | null> {
  let failures = 0;
  for (const base of rest) {
    try {
      const res = await fetch(`${base.replace(/\/$/, '')}/v1/signed_vaa/${chain}/${emitter}/${sequence}`, { signal: AbortSignal.timeout(15_000) });
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const b64 = body.vaaBytes ?? body.data?.vaa;
      if (!b64) continue;
      const vaa = parseVaa(Buffer.from(b64, 'base64'));
      if (vaa.emitterChain !== chain || vaa.emitter !== emitter || vaa.sequence !== sequence) {
        throw new Error(`${host(base)} answered with another message (${vaa.emitterChain}/${vaa.emitter}/${vaa.sequence})`);
      }
      if (expect && (vaa.consistency !== expect.consistency || !vaa.payload.equals(expect.payload))) {
        throw new Error(`${host(base)} answered ${chain}/${emitter}/${sequence} with another level or payload than was published`);
      }
      // Signatures the gateway would refuse are an endpoint's fault too: a bad answer stored would never be asked for again.
      const bad = verify ? await verify(vaa) : null;
      if (bad) throw new Error(`${host(base)} answered ${chain}/${emitter}/${sequence} with a VAA the gateway would refuse: ${bad}`);
      return vaa;
    } catch {
      failures++;
    }
  }
  if (failures === rest.length) throw new Error(`no Wormhole endpoint answered for ${chain}/${emitter}/${sequence}`);
  return null;
}
