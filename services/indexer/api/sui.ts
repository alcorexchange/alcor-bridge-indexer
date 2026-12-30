/** A withdrawal's release on Sui, as the Move calls a wallet makes. */

import { keccak_256 } from '@noble/hashes/sha3.js';

import type { WithdrawalArtifact } from '../../../src/savanna/withdrawalArtifact.ts';
import { frozenSubmitRoot } from '../../../src/savanna/withdrawalProof.ts';
import { decodePolicy, type FinalizerPolicy } from '../../../src/savanna/policyDiff.ts';
import { signerIds, signersCarry } from '../../../src/savanna/root.ts';
import { planWalk, unknownTo, walkUrl, type Handover, type Held } from '../../../src/savanna/walk.ts';
import type { SubmitRootArgs } from '../../../src/savanna/withdrawalProof.ts';
import { clientState, unknownKeys, vaultState, type VaultState } from '../../../src/sui/client.ts';
import { settleCall, submitRootCall } from '../../../src/sui/withdrawal.ts';
import type { TransferRow } from '../db.ts';
import type { Deps } from './deps.ts';
import { fail, type Reply } from './http.ts';
import { storedHandovers } from './settle.ts';

/** A Sui vault read once a minute: its package, client and coins change only by an owner's hand. */
const suiVaults = new Map<string, { at: number; state: Promise<VaultState> }>();
function suiVaultSoon(graphql: string[], vault: string): Promise<VaultState> {
  const hit = suiVaults.get(vault);
  if (hit && Date.now() - hit.at < 60_000) return hit.state;
  const state = vaultState(graphql, vault);
  state.catch(() => suiVaults.delete(vault));
  suiVaults.set(vault, { at: Date.now(), state });
  return state;
}

/**
 * A withdrawal's release on Sui, as the Move calls a wallet makes: the root
 * first (`submit_claimed_root_entry`, a root already trusted is trusted again), then
 * `release_entry<coin>` before the deadline or `expire_entry` after it. Both in
 * one programmable transaction is the usual way.
 *
 * The client checks a certificate by the seats it holds and must know every
 * signer (Move has no proof-of-possession path), so it may lag Telos by many
 * generations: a lag alone asks for nothing. Only when the certificate does not
 * verify as the client stands does `catchUp` name the handovers to walk first —
 * the fewest, `/v1/handovers?generations=…` (`suiCalls`: `submit_claimed_root_entry`
 * and `install_policy` each). When no walk makes it verify, `unavailable` says
 * why.
 */
export async function suiWithdrawalProof(deps: Deps, row: TransferRow, artifact: WithdrawalArtifact): Promise<Reply> {
  const sui = deps.cfg.sui?.[0];
  if (!sui) return fail(404, 'NOT_FOUND', 'this instance has no Sui endpoint (SUI_GRAPHQL)');
  const vault = await suiVaultSoon(sui.graphql, artifact.vault);
  const token = String((artifact.release as any).token).replace(/^0x/, '').toLowerCase();
  const coin = vault.assets.find((a) => a.token === token);
  if (!coin) return fail(404, 'NOT_FOUND', `the vault ${artifact.vault} lists no coin with token ${token}`);
  const client = await clientState(sui.graphql, vault.telosClient);
  const root = frozenSubmitRoot(artifact.submitRoot);
  const signing = Number(root.finality.activeGeneration);
  const { walk, unavailable } = await suiWalk(deps, sui.graphql, client, root, signing);
  // The newest version of the vault's package: an upgrade retires the code before it.
  const ids = { package: vault.callPackage, telosClient: vault.telosClient, vault: vault.vault, coinType: '0x' + coin.coinType };
  return {
    code: 200,
    body: {
      key: row.key,
      direction: 'withdrawal',
      chain: sui.chain.id,
      burnBlock: artifact.burnBlock,
      rootBlock: artifact.rootBlock,
      vault: artifact.vault,
      status: row.status,
      deadline: row.deadline,
      sui: {
        ...ids,
        signingGeneration: signing,
        seatedGeneration: client.generation,
        // set only when the client must walk before it takes the certificate: exactly those handovers
        catchUp: walkUrl(walk),
        unavailable,
        calls: {
          submitRoot: submitRootCall(ids.package, ids.telosClient, root),
          release: settleCall('release', ids, artifact),
          expire: settleCall('expire', ids, artifact),
        },
      },
    },
  };
}

/**
 * The handovers the Sui client must walk before `root` verifies on it: none when
 * its held seats carry the signers and it knows every signer key.
 */
async function suiWalk(
  deps: Deps, graphql: string[], client: { generation: number; keysTable: string }, root: SubmitRootArgs, signing: number,
): Promise<{ walk: Handover[]; unavailable: string | null }> {
  const handovers = storedHandovers(deps, client.generation, signing);
  const held = await suiHeld(deps, graphql, client, [root, ...handovers.map((h) => h.submitRoot)].flatMap(signerIds));
  if (!held) return { walk: [], unavailable: `the indexer holds no policy of generation ${client.generation}, the one the client seats: ask again later` };
  const verifies = async (h: Held) => (await h.carries(root)) === true && !(await unknownTo(h, root)).length;
  const plan = await planWalk({ held, target: root, verifies, handovers });
  return plan.unavailable ? { walk: [], unavailable: plan.unavailable } : { walk: plan.walk, unavailable: null };
}

/**
 * The policy the Sui client holds, for a plan that may ask about `keyIds`,
 * read in one go. Null when the indexer holds no
 * policy of the generation the client seats.
 */
async function suiHeld(
  deps: Deps, graphql: string[], client: { generation: number; keysTable: string }, keyIds: string[],
): Promise<Held | null> {
  const stored = deps.store.getPolicy(client.generation);
  if (!stored) return null;
  const policy = decodePolicy(stored.body);
  const unknown = new Set((await unknownKeys(graphql, client.keysTable, keyIds.map((id) => `0x${id}`))).map((id) => id.replace(/^0x/, '')));
  return {
    generation: client.generation,
    carries: async (s) => signersCarry(s, policy),
    knows: async (id) => !unknown.has(id),
  };
}

/**
 * Why a certificate of the `signing` policy would not verify on a client,
 * whatever it walks first; null when it would. A key the client does not know
 * is nothing by itself: whoever settles a withdrawal walks it to the policy
 * that brings the key. Asked with every finalizer signing, so every key counts.
 */
export async function strandedAt(held: Held, handovers: Handover[], signing: FinalizerPolicy): Promise<string | null> {
  const ids = policyIds(signing);
  const all = {
    bits: Buffer.alloc(Math.ceil(ids.length / 8), 0xff).toString('hex'),
    policyKeys: ids,
    finality: { activeGeneration: signing.generation },
  } as unknown as SubmitRootArgs;
  const verifies = async (h: Held) => (await h.carries(all)) === true && !(await unknownTo(h, all)).length;
  return (await planWalk({ held, target: all, verifies, handovers })).unavailable;
}

const policyIds = (p: FinalizerPolicy): string[] => p.finalizers.map((f) => Buffer.from(keccak_256(f.publicKey)).toString('hex'));

/** `strandedAt` for the Sui client and Telos's newest policy; a policy the indexer lacks is the quorum's alarm to raise. */
export async function suiStranded(deps: Deps, graphql: string[], client: { generation: number; keysTable: string }): Promise<string | null> {
  const newest = deps.store.listPolicies().at(-1);
  if (!newest || newest.generation <= client.generation) return null;
  const signing = decodePolicy(deps.store.getPolicy(newest.generation)!.body);
  const handovers = storedHandovers(deps, client.generation, newest.generation);
  const held = await suiHeld(deps, graphql, client, [...handovers.flatMap((h) => signerIds(h.submitRoot)), ...policyIds(signing)]);
  return held && strandedAt(held, handovers, signing);
}
