/** A withdrawal's settlement on NEAR, as the function calls a wallet sends to the vault. */

import { keccak_256 } from '@noble/hashes/sha3.js';

import { isTrusted, knowsKey, nearVaultState, seatOf } from '../../../src/near/client.ts';
import { planNearSettle, type NearHandover } from '../../../src/near/settle.ts';
import { recipientOf } from '../../../src/near/withdrawal.ts';
import { decodePolicy } from '../../../src/savanna/policyDiff.ts';
import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import type { TransferRow } from '../db.ts';
import { nearAccountKey, nearRouteOf } from '../nearVault.ts';
import type { Deps } from './deps.ts';
import { fail, type Reply } from './http.ts';
import { moveProof, registrationsSoon, rootCandidates } from './settle.ts';

/** The vault of the first NEAR chain this instance shows that the ledger routes to. */
export async function firstNearVault(deps: Deps): Promise<string | undefined> {
  for (const near of deps.cfg.near ?? []) {
    const route = await nearRouteOf(deps.cfg, near.chain.domain).catch(() => undefined);
    if (route) return route.vault;
  }
  return undefined;
}

/** Finalizer keys by keccak id (bare hex), from every policy the store holds; a generation's policy never changes. */
const rawKeys = new Map<string, string>();
const keysRead = new Set<number>();
function rawKeyOf(deps: Deps): (id: string) => string | undefined {
  for (const { generation } of deps.store.listPolicies()) {
    if (keysRead.has(generation)) continue;
    const stored = deps.store.getPolicy(generation);
    if (!stored) continue;
    for (const f of decodePolicy(stored.body).finalizers) {
      rawKeys.set(Buffer.from(keccak_256(f.publicKey)).toString('hex'), Buffer.from(f.publicKey).toString('hex'));
    }
    keysRead.add(generation);
  }
  return (id) => rawKeys.get(id);
}

/** A view asked once per request for each argument. */
function once<T>(read: (arg: string) => Promise<T>): (arg: string) => Promise<T> {
  const seen = new Map<string, Promise<T>>();
  return (arg) => {
    if (!seen.has(arg)) seen.set(arg, read(arg));
    return seen.get(arg)!;
  };
}

/**
 * A withdrawal's settlement on NEAR, as the function calls a wallet sends to the
 * vault, in order (`near.calls`, src/near/settle.ts): the handovers to walk when
 * the vault can no longer check the certificate, the signer keys it must be
 * taught, `submit_root` unless the root is already trusted, then `release`
 * before the deadline or `expire` after it. Nothing the vault would refuse is
 * handed out: when no such sequence can be built, `near.unavailable` says why
 * and `near.calls` is empty.
 *
 * `release` names the recipient's account id, whose sha256 the withdrawal
 * carries. The indexer knows it when the burn's memo names it (a plain
 * withdrawal's `…:0:<account>`, a hop's `…|<back>|<account>`) or the vault's
 * logs named that account (a depositor, a refund address, an earlier
 * recipient); otherwise `recipient` is null in the call and the wallet puts in
 * its own account id, which the vault checks against `recipientAddress`.
 */
export async function nearWithdrawalProof(deps: Deps, row: TransferRow, artifact: WithdrawalArtifact): Promise<Reply> {
  const near = (deps.cfg.near ?? []).find((n) => n.chain.domain === String(row.domain));
  if (!near) return fail(404, 'NOT_FOUND', 'this instance has no endpoint for that NEAR network (NEAR_RPC / NEAR_TESTNET_RPC)');
  const route = await nearRouteOf(deps.cfg, near.chain.domain);
  if (!route) return fail(404, 'NOT_FOUND', `the ledger has no route to ${near.chain.name}`);
  const vault = await nearVaultState(near.rpc, route.vault);
  const release = artifact.release as any;
  const token = String(release.token).replace(/^0x/, '').toLowerCase();
  const asset = vault.assets.find((a) => a.token === token);
  if (!asset) return fail(404, 'NOT_FOUND', `the vault ${route.vault} lists no token with address ${token}`);
  const recipientAddress = String(release.recipient).replace(/^0x/, '').toLowerCase();
  const known = deps.store.getMeta(nearAccountKey(recipientAddress)) ?? null;
  const recipient = recipientOf({ recipient: String(release.recipient), memo: String(release.memo ?? '0x') }, known);
  // The vault releases up to the deadline second and expires only after it.
  const pastDeadline = row.deadline !== null && row.deadline < Math.floor(Date.now() / 1000);

  const handovers: NearHandover[] = [];
  for (const h of deps.store.handoversAfter(vault.client.generation, 100)) {
    try {
      handovers.push({ generation: h.generation, submitRoot: JSON.parse(h.body).submitRoot });
    } catch {
      // a body that does not parse walks no one
    }
  }
  const plan = await planNearSettle({
    vault: route.vault,
    artifact,
    domain: String(row.domain),
    view: {
      generation: vault.client.generation,
      threshold: vault.client.threshold,
      isTrusted: once((root) => isTrusted(near.rpc, route.vault, root)),
      seat: once((raw) => seatOf(near.rpc, route.vault, raw)),
      knows: once((raw) => knowsKey(near.rpc, route.vault, raw)),
    },
    rawOf: rawKeyOf(deps),
    handovers,
    candidates: rootCandidates(deps, row.key, Number(artifact.submitRoot.finality.activeGeneration)),
    move: moveProof(deps, artifact),
    registrations: registrationsSoon,
    token: asset.tokenId,
    recipient,
    pastDeadline,
  });

  return {
    code: 200,
    body: {
      key: row.key,
      direction: 'withdrawal',
      chain: near.chain.id,
      burnBlock: artifact.burnBlock,
      rootBlock: artifact.rootBlock,
      vault: artifact.vault,
      status: row.status,
      deadline: row.deadline,
      near: {
        network: near.chain.network,
        vault: route.vault,
        token: asset.tokenId,
        recipient,
        recipientAddress,
        signingGeneration: Number(plan.root.submitRoot.finality.activeGeneration),
        seatedGeneration: vault.client.generation,
        // the generations the calls walk the vault's client to first; empty while it can check the certificate
        walk: plan.walk,
        unknownSigners: plan.unknownSigners,
        rootTrusted: plan.root.trusted,
        // the root the calls settle against: the frozen one, or a newer one the proof was moved onto
        root: { mroot: plan.root.mroot, asOf: plan.root.asOf, moved: plan.root.moved, source: plan.root.source },
        action: pastDeadline ? 'expire' : 'release',
        ...(plan.unavailable ? { unavailable: plan.unavailable } : {}),
        calls: plan.calls,
      },
    },
  };
}
