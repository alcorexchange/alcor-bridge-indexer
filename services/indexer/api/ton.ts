/** A withdrawal's settlement on TON, as the messages a wallet sends to the vault. */

import { decodePolicy } from '../../../src/savanna/policyDiff.ts';
import type { Registration } from '../../../src/savanna/registrations.ts';
import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import { isTrusted, knowsKey, seatOf, tonVaultState } from '../../../src/ton/client.ts';
import { chooseRoot, signerIds, signersCarry } from '../../../src/savanna/root.ts';
import { planWalk, unknownTo, walkUrl, type Handover, type Held } from '../../../src/savanna/walk.ts';
import { maxNewKeys, settleMessages } from '../../../src/ton/withdrawal.ts';
import type { TransferRow } from '../db.ts';
import { tonRouteOf } from '../tonVault.ts';
import type { Deps } from './deps.ts';
import { fail, type Reply } from './http.ts';
import { moveProof, registrationsSoon, rootCandidates, storedHandovers } from './settle.ts';

/** The vault (`0:<hex>`) of the first TON chain this instance shows that the ledger routes to. */
export async function firstTonVault(deps: Deps): Promise<string | undefined> {
  for (const ton of deps.cfg.ton ?? []) {
    const route = await tonRouteOf(deps.cfg, ton.chain.domain).catch(() => undefined);
    if (route) return route.vault;
  }
  return undefined;
}

/**
 * A withdrawal's settlement on TON, as the messages a wallet sends to the vault,
 * in order (`ton.messages`, TON Connect's `{ address, amount, payload }`):
 * `SubmitRoot` unless the root is already trusted — carrying the key of each
 * signer the vault's Telos client does not hold, with its proof of possession
 * from Telos's `regfinkey` history (checked there, kept nowhere; at most
 * `maxNewKeys`, one on a transition, else `unavailable`) — then `Release` before the deadline or
 * `Expire` after it. Anyone may send them; the recipient is the one the
 * withdrawal names, on workchain 0, and the fee goes to the sender.
 *
 * The client may seat an older generation than the one that signed: the vault
 * checks a certificate by the seats it holds, so a lag alone asks for nothing.
 * Only when the vault would not take the certificate as it stands does `catchUp`
 * name the handovers to walk first — the fewest, `/v1/handovers?generations=…`
 * (`tonMessages`) — with no `messages` and `unavailable` saying so. A signer key
 * no history holds is listed in `unknownSigners`.
 *
 * When the vault has moved past the generation that signed the frozen root and
 * does not trust that root, the proof is moved onto a newer root — one it
 * trusts, or one with a certificate it can check (`ton.root`, src/savanna/root.ts).
 */
export async function tonWithdrawalProof(deps: Deps, row: TransferRow, artifact: WithdrawalArtifact): Promise<Reply> {
  const ton = (deps.cfg.ton ?? []).find((t) => t.chain.domain === String(row.domain));
  if (!ton) return fail(404, 'NOT_FOUND', 'this instance has no endpoint for that TON network (TON_TONCENTER / TON_TESTNET_TONCENTER)');
  const route = await tonRouteOf(deps.cfg, ton.chain.domain);
  if (!route) return fail(404, 'NOT_FOUND', `the ledger has no route to ${ton.chain.name}`);
  const release = artifact.release as any;
  const token = String(release.token).replace(/^0x/, '').toLowerCase();
  const vault = await tonVaultState(ton.center, route.vault, [token]);
  if (!vault.assets.length) return fail(404, 'NOT_FOUND', `the vault ${route.vault} lists no token ${token}`);

  // The frozen root, or a newer one when the vault no longer takes the frozen certificate (src/savanna/root.ts).
  // Whether a certificate's signers carry the vault's threshold: from the stored policy of its generation,
  // else from the vault's own seats as verifyHeld counts them; undefined when neither can be read.
  const stored = deps.store.getPolicy(vault.client.generation);
  const heldPolicy = stored ? decodePolicy(stored.body) : undefined;
  const carries = async (s: Parameters<typeof signersCarry>[0]): Promise<boolean | undefined> => {
    if (heldPolicy) return signersCarry(s, heldPolicy);
    try {
      let weight = 0n;
      for (const id of signerIds(s)) {
        const seat = await seatOf(ton.center, route.vault, id);
        if (seat.generation === vault.client.generation) weight += seat.weight;
      }
      return vault.client.threshold > 0n && weight >= vault.client.threshold;
    } catch {
      return undefined;
    }
  };
  const choice = await chooseRoot({
    artifact, vaultGeneration: vault.client.generation, domain: String(row.domain), carries,
    isTrusted: (mroot) => isTrusted(ton.center, route.vault, mroot),
    candidates: rootCandidates(deps, row.key, Number(artifact.submitRoot.finality.activeGeneration)),
    move: moveProof(deps, artifact),
  });
  const root = choice.submitRoot;
  const signing = Number(root.finality.activeGeneration);
  // The signers: the keys of the signing policy whose bit is set, by keccak id.
  const bits = Buffer.from(root.bits.replace(/^0x/, ''), 'hex');
  const signers = new Set(root.policyKeys
    .filter((_, i) => (bits[i >> 3] >> (i & 7)) & 1)
    .map((k) => k.replace(/^0x/, '').toLowerCase()));
  // The signers' keys matter only for a certificate that is sent.
  const trusted = choice.trusted;
  const known = trusted ? [] : (await registrationsSoon()).filter((r) => signers.has(r.keyId.replace(/^0x/, '').toLowerCase()));
  const knows = knowsOf(ton.center, route.vault);
  const learn: Registration[] = [];
  for (const r of known) if (!(await knows(r.keyId))) learn.push(r);
  const unknownSigners = trusted ? [] : [...signers].filter((id) => !known.some((r) => r.keyId.replace(/^0x/, '').toLowerCase() === id));
  // Whether the vault takes this certificate as it stands: the signers' seats of the generation it holds carry its
  // threshold, and the keys it does not hold fit in one SubmitRoot (fewer on a transition). A lag alone asks for
  // nothing: only when it does not take it is the vault walked, over the fewest handovers (src/savanna/walk.ts).
  const most = maxNewKeys(root);
  const registered = new Set(known.map((r) => r.keyId.replace(/^0x/, '').toLowerCase()));
  const verifies = async (h: Held) => {
    if ((await h.carries(root)) !== true) return false;
    const unknown = await unknownTo(h, root);
    return unknown.length <= most && unknown.every((id) => registered.has(id));
  };
  const held: Held = { generation: vault.client.generation, carries, knows };
  let unavailable = choice.unavailable;
  let walk: Handover[] = [];
  if (!unavailable && !trusted && !(await verifies(held))) {
    if ((await carries(root)) === undefined) {
      unavailable = 'whether the signers carry the vault\'s threshold could not be read: ask again later';
    } else {
      const plan = await planWalk({ held, target: root, verifies, handovers: storedHandovers(deps, vault.client.generation, signing) });
      walk = plan.unavailable ? [] : plan.walk;
      unavailable = plan.unavailable
        ?? `the vault's Telos client takes this certificate only after walking handover(s) ${walk.map((h) => h.generation).join(', ')}: send their tonMessages (catchUp), then ask again`;
    }
  }
  // The vault releases up to the deadline second and expires only after it.
  const pastDeadline = row.deadline !== null && row.deadline < Math.floor(Date.now() / 1000);

  return {
    code: 200,
    body: {
      key: row.key,
      direction: 'withdrawal',
      chain: ton.chain.id,
      burnBlock: artifact.burnBlock,
      rootBlock: artifact.rootBlock,
      vault: artifact.vault,
      status: row.status,
      deadline: row.deadline,
      ton: {
        network: ton.chain.network,
        vault: route.vault,
        token,
        jettonWallet: vault.assets[0].wallet,
        recipient: `0:${String(release.recipient).replace(/^0x/, '').toLowerCase()}`,
        signingGeneration: signing,
        seatedGeneration: vault.client.generation,
        // set only when the vault must walk before it takes the certificate: exactly those handovers
        catchUp: walkUrl(walk),
        unknownSigners,
        rootTrusted: trusted,
        // the root the messages settle against: the frozen one, or a newer one the proof was moved onto
        root: { mroot: choice.mroot, asOf: choice.asOf, moved: choice.moved, source: choice.source },
        action: pastDeadline ? 'expire' : 'release',
        // Nothing the vault would take can be built now: no messages, and why — never ones it would refuse.
        ...(unavailable ? { unavailable } : {}),
        messages: unavailable ? [] : settleMessages({ vault: route.vault, artifact: { ...artifact, release: choice.release }, submitRoot: root, learn, trusted, pastDeadline }),
      },
    },
  };
}

/** Whether the vault knows a key, asked once per key. */
function knowsOf(center: Parameters<typeof knowsKey>[0], vault: string): (id: string) => Promise<boolean> {
  const asked = new Map<string, Promise<boolean>>();
  return (id) => {
    const key = id.replace(/^0x/, '').toLowerCase();
    let hit = asked.get(key);
    if (!hit) {
      hit = knowsKey(center, vault, key);
      asked.set(key, hit);
    }
    return hit;
  };
}
