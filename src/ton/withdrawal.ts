/**
 * A frozen withdrawal artifact (`assembleWithdrawalArtifact`) as the messages a
 * TON wallet sends to the vault (contracts/ton/Vault.tolk in the bridge
 * repository): TON Connect's `{ address, amount, payload }`, the payload a
 * base64 bag of cells.
 *
 * The artifact is the one the EVM path freezes. TON takes the signature
 * compressed (TVM's BLS opcodes read the 96-byte form), the `wdlog` data as a
 * snake chain, each branch as a dictionary of (sibling, side), and with every
 * hash-to-G2 the field reductions RFC 9380 needs — TVM's integers are 257 bits
 * and p is 381, so the vault checks u < p and q·p + u = tv instead of reducing.
 *
 * contracts/ton/tests/settle.test.ts sends what this builds to the vault in the
 * sandbox; the layouts are the vault's, so a change there is a change here.
 */
import { expand_message_xmd } from '@noble/curves/abstract/hash-to-curve';
import { bls12_381 } from '@noble/curves/bls12-381';
import { sha256 } from '@noble/hashes/sha256';
import { keccak_256 } from '@noble/hashes/sha3';
import { Address, beginCell, type Builder, type Cell, Dictionary } from '@ton/core';

import type { SubmitRootArgs } from '../savanna/withdrawalProof.ts';
import { fromHex } from '../sui/bcs.ts';
import { eip2537G2ToRaw, wdlogData } from '../sui/withdrawal.ts';

export const OP = { submitRoot: 0xa1c0c001, installPolicy: 0xa1c0c002, release: 0xa1c0c005, expire: 0xa1c0c006 } as const;

const DST_NUL = 'BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_NUL_';
const DST_POP = 'BLS_POP_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_';
const P = bls12_381.fields.Fp.ORDER;

const big = (b: Uint8Array) => (b.length ? BigInt('0x' + Buffer.from(b).toString('hex')) : 0n);
const le = (b: Uint8Array) => big(Uint8Array.from(b).reverse());
const hex32 = (s: string) => { const b = Buffer.from(fromHex(s)); if (b.length !== 32) throw new Error(`expected 32 bytes, got ${b.length}`); return b; };
const bytes96 = (b: Uint8Array) => { if (b.length !== 96) throw new Error(`expected 96 bytes, got ${b.length}`); return beginCell().storeBuffer(Buffer.from(b)).endCell(); };

/** Hash-to-G2's field reductions of `msg`, as the vault's `Hint`s: u = tv mod p (384 bits), q = tv div p (136). */
export function hints(msg: Uint8Array, dst = DST_NUL): Cell {
  const e = expand_message_xmd(msg, Buffer.from(dst), 256, sha256);
  const b = beginCell();
  for (let i = 0; i < 4; i++) {
    const tv = big(e.subarray(64 * i, 64 * i + 64));
    b.storeRef(beginCell().storeUint(tv % P, 384).storeUint(tv / P, 136).endCell());
  }
  return b.endCell();
}

/** Antelope's affine little-endian G2 point (192 bytes) in the 96-byte compressed form TVM reads. */
export function g2Compressed(raw: Uint8Array): Uint8Array {
  if (raw.length !== 192) throw new Error('a G2 point is 192 raw bytes');
  const Fp2 = bls12_381.fields.Fp2;
  const x = Fp2.create({ c0: le(raw.subarray(0, 48)), c1: le(raw.subarray(48, 96)) });
  const y = Fp2.create({ c0: le(raw.subarray(96, 144)), c1: le(raw.subarray(144, 192)) });
  return bls12_381.G2.ProjectivePoint.fromAffine({ x, y }).toRawBytes(true);
}
const signatureOf = (eip2537: string) => g2Compressed(eip2537G2ToRaw(fromHex(eip2537)));

/** `block_header_state::compute_finality_digest`, what the certificate signs. */
export function finalityDigest(f: SubmitRootArgs['finality']): Uint8Array {
  const le32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const l3 = Buffer.concat([hex32(f.reversibleBlocksMroot), le32(f.qcClaimBlockNum), hex32(f.qcClaimFinalityDigest), le32(f.qcClaimTimestamp), le32(f.timestamp), hex32(f.baseDigest)]);
  const l2 = Buffer.concat([hex32(f.lastPendingPolicyDigest), le32(f.lastPendingPolicyStart), sha256(l3)]);
  return sha256(Buffer.concat([le32(f.majorVersion), le32(f.minorVersion), le32(f.activeGeneration), le32(f.lastPendingGeneration), hex32(f.finalityMroot), sha256(l2)]));
}

function finalityCell(f: SubmitRootArgs['finality']): Cell {
  const rest = beginCell().storeBuffer(hex32(f.reversibleBlocksMroot)).storeUint(f.qcClaimBlockNum, 32).storeBuffer(hex32(f.qcClaimFinalityDigest))
    .storeUint(f.qcClaimTimestamp, 32).storeUint(f.timestamp, 32).storeBuffer(hex32(f.baseDigest)).endCell();
  return beginCell().storeUint(f.majorVersion, 32).storeUint(f.minorVersion, 32).storeUint(f.activeGeneration, 32).storeUint(f.lastPendingGeneration, 32)
    .storeBuffer(hex32(f.finalityMroot)).storeBuffer(hex32(f.lastPendingPolicyDigest)).storeUint(f.lastPendingPolicyStart, 32).storeRef(rest).endCell();
}

/** A participation bitset: its length in bytes, then its bytes as one big-endian number. */
const bitset = (b: Builder, hexBits: string) => { const bytes = fromHex(hexBits); return b.storeUint(bytes.length, 8).storeUint(big(bytes), 256); };

/** Raw bytes in a snake chain, `per` to a cell. */
function snakeBytes(bytes: Uint8Array, per = 127): Cell {
  const build = (from: number): Cell => {
    const b = beginCell().storeBuffer(Buffer.from(bytes.subarray(from, from + per)));
    if (from + per < bytes.length) b.storeRef(build(from + per));
    return b.endCell();
  };
  return build(0);
}

/**
 * A packed finalizer policy as a snake chain cut at finalizer boundaries (an
 * entry longer than a cell split in 127-byte pieces), so the vault reads each
 * field whole: reading across cells costs it more gas than the policy's quorum.
 */
export function policyCells(packed: Uint8Array): Cell {
  let at = 0;
  const varuint = () => { let v = 0, shift = 0; for (;;) { const b = packed[at++]; v |= (b & 0x7f) << shift; if (!(b & 0x80)) return v; shift += 7; } };
  const chunks: Uint8Array[] = [];
  at = 12;
  const n = varuint();
  chunks.push(packed.subarray(0, at));
  for (let i = 0; i < n; i++) {
    const start = at;
    const description = varuint(); // read before adding: `at += varuint()` would add to the old `at`
    at += description + 8;
    const key = varuint();
    at += key;
    const entry = packed.subarray(start, at);
    for (let k = 0; k < entry.length; k += 127) chunks.push(entry.subarray(k, k + 127));
  }
  if (at !== packed.length) throw new Error('trailing bytes after the policy');
  const build = (i: number): Cell => { const b = beginCell().storeBuffer(Buffer.from(chunks[i])); if (i + 1 < chunks.length) b.storeRef(build(i + 1)); return b.endCell(); };
  return build(0);
}

/**
 * `SubmitRoot`: the signed block's finality inputs and the block's it claims, the held policy's half — with the keys of signers the vault
 * does not hold (`newKeys`, each with its proof of possession; the vault checks them and keeps
 * none) — the hints for the digest, and on a transition the pending half.
 */
export function submitRootBody(s: SubmitRootArgs, newKeys: KeyToLearn[] = []): Cell {
  const ids = Dictionary.empty(Dictionary.Keys.Uint(8), Dictionary.Values.BigUint(256));
  s.policyKeys.forEach((k, i) => ids.set(i, big(hex32(k))));
  const keys = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  for (const k of newKeys) keys.set(big(Buffer.from(keccak_256(k.raw))), newKeyCell(k));
  const held = bitset(beginCell(), s.bits).storeRef(bytes96(signatureOf(s.signature))).storeDict(ids).storeDict(keys).endCell();
  const transition = !!s.pending.policy && s.pending.policy !== '0x';
  const pending = transition
    ? bitset(beginCell().storeRef(policyCells(fromHex(s.pending.policy))), s.pending.bits).storeRef(bytes96(signatureOf(s.pending.signature))).endCell()
    : null;
  return beginCell().storeUint(OP.submitRoot, 32).storeRef(beginCell().storeRef(finalityCell(s.finality)).storeRef(finalityCell(s.claimed)).endCell()).storeRef(held).storeRef(hints(finalityDigest(s.finality))).storeMaybeRef(pending).endCell();
}

/** One step of a branch, Solidity-style bitmask decoded: bit i set = the node is on the left at step i. */
function branch(siblings: string[], path: string) {
  const d = Dictionary.empty(Dictionary.Keys.Uint(8), {
    serialize: (s: { sibling: Buffer; left: boolean }, b: Builder) => { b.storeBuffer(s.sibling).storeBit(s.left); },
    parse: () => { throw new Error('write-only'); },
  });
  siblings.forEach((s, i) => d.set(i, { sibling: hex32(s), left: ((BigInt(path) >> BigInt(i)) & 1n) === 1n }));
  return d;
}

/** The proof `Release` and `Expire` take: `wdlog`'s data, its receipt, the action branch, the finality leaf, the tree branch. */
export function proofCell(artifact: any): Cell {
  const r = artifact.release;
  return beginCell().storeRef(snakeBytes(wdlogData(artifact.vault, r))).storeUint(BigInt(r.recvSequence), 64).storeBuffer(hex32(r.witness))
    .storeDict(branch(r.actionSiblings, r.actionPath))
    .storeUint(r.majorVersion, 32).storeUint(r.minorVersion, 32).storeUint(r.blockNum, 32).storeUint(r.timestamp, 32).storeUint(r.parentTimestamp, 32)
    .storeBuffer(hex32(r.finalityDigest)).storeDict(branch(r.treeSiblings, r.treePath)).endCell();
}

export const releaseBody = (artifact: any) => beginCell().storeUint(OP.release, 32).storeRef(proofCell(artifact)).endCell();
export const expireBody = (artifact: any) => beginCell().storeUint(OP.expire, 32).storeRef(proofCell(artifact)).endCell();
export const installPolicyBody = (packedHex: string) => beginCell().storeUint(OP.installPolicy, 32).storeRef(policyCells(fromHex(packedHex))).endCell();

/** Vault.tolk's `NewKey`: a finalizer key (96 raw bytes) and its proof of possession, Antelope's POP ciphersuite. */
function newKeyCell(k: KeyToLearn): Cell {
  return beginCell().storeRef(bytes96(k.raw)).storeRef(bytes96(g2Compressed(k.pop))).storeRef(hints(k.raw, DST_POP)).endCell();
}

/**
 * One message a TON wallet sends, as TON Connect takes it: the vault's address
 * (bounceable, so a refusal comes back), nanoton, and the body. What the vault
 * does not spend stays with it as rent and gas.
 */
export type TonMessage = { address: string; amount: string; payload: string };

/**
 * Nanoton attached to each message. A message's gas comes out of its own value
 * (too little and the vault runs out of gas and refuses), and what is left the
 * vault keeps, so each is what its action burns with room for a fee rise,
 * measured on TON testnet and in the sandbox at 66.7 nanoton a gas unit:
 *
 *   SubmitRoot        305k gas, 0.02 TON; on a policy transition 805k, 0.054;
 *                     each key it brings (`newKeys`) a hash-to-G2 and a pairing
 *                     more, 97k, 0.0065 — six keys 865k, a transition with one
 *                     895k, with two 987k: TON's 1M allows `maxNewKeys`
 *   InstallPolicy     607k gas, 0.04
 *   Release / Expire  62k gas and two forwards, under 0.01; at the most Telos
 *                     allows — a 1024-byte memo (sent on as the payout's comment)
 *                     over a 30-step finality path — 111k, 0.0074 (contracts/ton
 *                     tests/withdrawals.test.ts); a jetton release also funds its
 *                     wallet transfers (Vault.tolk `LowGas`: 0.05 each, the fee's
 *                     too when there is one, and 0.02)
 */
export const ATTACH = {
  submitRoot: '30000000', submitRootTransition: '70000000', newKey: '10000000', installPolicy: '60000000',
  release: '20000000', releaseJetton: '80000000', releaseJettonWithFee: '130000000', expire: '20000000',
} as const;

const message = (vault: string, amount: string, body: Cell): TonMessage =>
  ({ address: Address.parse(vault).toString({ bounceable: true }), amount, payload: body.toBoc().toString('base64') });

/** A signer key the vault does not know, with its proof of possession (`regfinkey`). */
export type KeyToLearn = { raw: Uint8Array; pop: Uint8Array };

/**
 * The most signer keys one `SubmitRoot` brings, with a margin under TON's 1M gas: six on a plain
 * certificate (865k), one on a policy transition (895k; two are 987k). A vault further behind
 * walks the handovers first (`/v1/handovers`): each installs its policy, keys and all, and the
 * proof is asked for again.
 */
export const MAX_NEW_KEYS = 6;
export const MAX_NEW_KEYS_TRANSITION = 1;
const isTransition = (s: SubmitRootArgs) => !!s.pending.policy && s.pending.policy !== '0x';
export const maxNewKeys = (s: SubmitRootArgs) => (isTransition(s) ? MAX_NEW_KEYS_TRANSITION : MAX_NEW_KEYS);

/** The most a `SubmitRoot` attaches: a plain one or a transition, each with the most keys it may bring. */
export const MAX_SUBMIT_ROOT_ATTACH = [
  BigInt(ATTACH.submitRoot) + BigInt(MAX_NEW_KEYS) * BigInt(ATTACH.newKey),
  BigInt(ATTACH.submitRootTransition) + BigInt(MAX_NEW_KEYS_TRANSITION) * BigInt(ATTACH.newKey),
].reduce((a, b) => (a > b ? a : b));

/**
 * The messages that settle a frozen withdrawal on TON, in order: `SubmitRoot`
 * unless the root is already trusted — carrying the key of each signer the
 * vault's client does not know — then `Release` before the deadline or
 * `Expire` after it. TON Connect sends up to four in one request.
 */
export function settleMessages(o: { vault: string; artifact: any; submitRoot: SubmitRootArgs; learn: KeyToLearn[]; trusted: boolean; pastDeadline: boolean }): TonMessage[] {
  if (!o.trusted && o.learn.length > maxNewKeys(o.submitRoot)) {
    throw new Error(`${o.learn.length} signer keys the vault does not know: this SubmitRoot brings ${maxNewKeys(o.submitRoot)}; walk the handovers first`);
  }
  const out: TonMessage[] = [];
  if (!o.trusted) out.push(message(o.vault, submitRootAttach(o.submitRoot, o.learn.length), submitRootBody(o.submitRoot, o.learn)));
  const r = o.artifact.release;
  const jetton = !/^(0x)?0{64}$/.test(String(r.token));
  const release = jetton ? (BigInt(r.fee) > 0n ? ATTACH.releaseJettonWithFee : ATTACH.releaseJetton) : ATTACH.release;
  out.push(o.pastDeadline ? message(o.vault, ATTACH.expire, expireBody(o.artifact)) : message(o.vault, release, releaseBody(o.artifact)));
  return out;
}

const submitRootAttach = (s: SubmitRootArgs, newKeys = 0) =>
  String(BigInt(isTransition(s) ? ATTACH.submitRootTransition : ATTACH.submitRoot) + BigInt(newKeys) * BigInt(ATTACH.newKey));

/** The two messages that walk the vault's client over one policy handover: its root, then its policy. */
export function handoverMessages(vault: string, s: SubmitRootArgs): TonMessage[] {
  return [message(vault, submitRootAttach(s), submitRootBody(s)), message(vault, ATTACH.installPolicy, installPolicyBody(s.pending.policy))];
}
