/**
 * A throwaway guardian set for tests: 19 keys from fixed seeds, and VAAs signed
 * by 13 of them as the guardians sign — keccak256(keccak256(body)), (index, r,
 * s, v) — so the prover's signature check (`signedBy`) runs on them.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { sha256 } from '@noble/hashes/sha2';

import type { Guardians } from '../../services/indexer/wormhole.ts';

const privs = Array.from({ length: 19 }, (_, i) => sha256(Buffer.from(`alcor-indexer-test-guardian-${i}`)));
export const TEST_SET = 7;
export const TEST_KEYS = privs.map((p) => Buffer.from(keccak_256(secp256k1.getPublicKey(p, false).subarray(1))).subarray(12).toString('hex'));

/** The gateway holds the test set, and nothing else. */
export const testGuardians: Guardians = async (index) => (index === TEST_SET ? TEST_KEYS : null);

/** A VAA over `body`, signed by the first `signers` guardians of the test set. */
export function signedVaa(body: Buffer, signers = 13): Buffer {
  const digest = keccak_256(keccak_256(body));
  const sigs = Array.from({ length: signers }, (_, i) => {
    const s = secp256k1.sign(digest, privs[i]!);
    return Buffer.concat([Buffer.of(i), Buffer.from(s.toCompactRawBytes()), Buffer.of(s.recovery)]);
  });
  const head = Buffer.alloc(6);
  head[0] = 1;
  head.writeUInt32BE(TEST_SET, 1);
  head[5] = signers;
  return Buffer.concat([head, ...sigs, body]);
}
