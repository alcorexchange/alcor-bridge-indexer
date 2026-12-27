/**
 * A withdrawal settled on a chain that trusts one NEAR MPC signature over the
 * Telos `wdlog` (Solana, Tron): the NEAR calls that get it signed, and the
 * signature once made.
 *
 * The chain does not check Telos itself. The NEAR signer (contracts/near-signer)
 * holds the NEAR vault's Telos client, so the calls are the NEAR vault's plan
 * (src/near/settle.ts: walk the client's policy, teach it keys, the root unless
 * trusted) addressed to the signer and ending in `request`; the MPC's signature
 * lands in the signer's state. The chain then pays on the withdrawal's `wdlog`
 * data and that signature, or after the deadline retires it on the same two.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';

import { isTrusted, knowsKey, seatOf } from '../../../src/near/client.ts';
import { nearView } from '../../../src/near/rpc.ts';
import { planNearSettle, type NearHandover } from '../../../src/near/settle.ts';
import { CALL_DEPOSIT, CALL_GAS, type NearCall } from '../../../src/near/withdrawal.ts';
import { decodePolicy } from '../../../src/savanna/policyDiff.ts';
import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import type { TransferRow } from '../db.ts';
import type { Deps } from './deps.ts';
import type { Reply } from './http.ts';
import { moveProof, registrationsSoon, rootCandidates } from './settle.ts';

/** Finalizer keys by keccak id (bare hex), from every policy the store holds. */
function rawKeyOf(deps: Deps): (id: string) => string | undefined {
  const keys = new Map<string, string>();
  for (const { generation } of deps.store.listPolicies()) {
    const stored = deps.store.getPolicy(generation);
    if (!stored) continue;
    for (const f of decodePolicy(stored.body).finalizers) {
      keys.set(Buffer.from(keccak_256(f.publicKey)).toString('hex'), Buffer.from(f.publicKey).toString('hex'));
    }
  }
  return (id) => keys.get(id);
}

function once<T>(read: (arg: string) => Promise<T>): (arg: string) => Promise<T> {
  const seen = new Map<string, Promise<T>>();
  return (arg) => {
    if (!seen.has(arg)) seen.set(arg, read(arg));
    return seen.get(arg)!;
  };
}

/** The signer's `request`: the proof, the storage and the MPC's fee attached (the rest refunded). */
const requestCall = (signer: string) => (proof: Record<string, unknown>): NearCall =>
  ({ contract: signer, method: 'request', args: { proof }, deposit: CALL_DEPOSIT, gas: CALL_GAS });

/** The NEAR signer a chain's withdrawals go through, and where to read it. */
export type SignerOf = { signer: string; nearRpc: string[] };

/**
 * The reply for a withdrawal to such a chain: `section` (the chain's own fields,
 * among them `data`, the bytes signed) under `name`, with the signature, or the
 * calls that get it made. `token` / `recipient` are as the NEAR planner wants
 * them for a release (unused: the last call is the signer's `request`). `width`
 * is the `wdlog`'s address width on Telos: 32 for Solana, 20 for Tron (NV-7).
 */
export async function signedWithdrawalProof(
  deps: Deps, row: TransferRow, artifact: WithdrawalArtifact, s: SignerOf,
  chain: string, domain: string, name: string, section: Record<string, unknown>, token: string, recipient: string,
  width: 20 | 32,
): Promise<Reply> {
  const release = artifact.release as any;
  const id = String(release.id ?? row.key.replace(/^w:/, ''));
  const pastDeadline = row.deadline !== null && row.deadline < Math.floor(Date.now() / 1000);
  const base = {
    key: row.key,
    direction: 'withdrawal',
    chain,
    burnBlock: artifact.burnBlock,
    rootBlock: artifact.rootBlock,
    vault: artifact.vault,
    status: row.status,
    deadline: row.deadline,
  };
  const full = { ...section, signer: s.signer, action: pastDeadline ? 'expire' : 'release' };

  // Signed already: the chain needs nothing else.
  const signature = await nearView<string | null>(s.nearRpc, s.signer, 'get_signature', { domain, id });
  if (signature) return { code: 200, body: { ...base, [name]: { ...full, signature, calls: [] } } };
  if (await nearView<boolean>(s.nearRpc, s.signer, 'is_requested', { domain, id })) {
    return { code: 200, body: { ...base, [name]: { ...full, signature: null, requested: true, calls: [] } } };
  }

  const client = await nearView<{ generation: number; threshold: string }>(s.nearRpc, s.signer, 'get_client');
  const handovers: NearHandover[] = [];
  for (const h of deps.store.handoversAfter(Number(client.generation), 100)) {
    try {
      handovers.push({ generation: h.generation, submitRoot: JSON.parse(h.body).submitRoot });
    } catch {
      // a body that does not parse walks no one
    }
  }
  const plan = await planNearSettle({
    vault: s.signer,
    artifact,
    domain: String(row.domain),
    view: {
      generation: Number(client.generation),
      threshold: BigInt(client.threshold),
      isTrusted: once((root) => isTrusted(s.nearRpc, s.signer, root)),
      seat: once((raw) => seatOf(s.nearRpc, s.signer, raw)),
      knows: once((raw) => knowsKey(s.nearRpc, s.signer, raw)),
    },
    rawOf: rawKeyOf(deps),
    handovers,
    candidates: rootCandidates(deps, row.key, Number(artifact.submitRoot.finality.activeGeneration)),
    move: moveProof(deps, artifact),
    registrations: registrationsSoon,
    token,
    recipient,
    pastDeadline,
    final: requestCall(s.signer),
    width,
  });
  return {
    code: 200,
    body: {
      ...base,
      [name]: {
        ...full,
        signature: null,
        signingGeneration: Number(plan.root.submitRoot.finality.activeGeneration),
        seatedGeneration: Number(client.generation),
        walk: plan.walk,
        unknownSigners: plan.unknownSigners,
        rootTrusted: plan.root.trusted,
        root: { mroot: plan.root.mroot, asOf: plan.root.asOf, moved: plan.root.moved, source: plan.root.source },
        ...(plan.unavailable ? { unavailable: plan.unavailable } : {}),
        calls: plan.calls,
      },
    },
  };
}
