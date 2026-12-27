/**
 * The function calls that settle a frozen withdrawal on NEAR, decided by the
 * vault's own rules (contracts/near/src/client.rs):
 *
 * - a root the vault trusts needs nothing but `release` / `expire`;
 * - a certificate verifies when every signer is a key the vault knows and the
 *   signers' seats of the generation it holds reach its threshold. The client
 *   may lag Telos by many generations while that holds (it is the EVM client's
 *   rule): a lag alone asks for nothing;
 * - when it does not hold, the vault is walked forward first. `install_policy`
 *   takes any newer generation a trusted root committed to, so one handover
 *   whose certificate the held seats carry moves the vault as far as that
 *   handover in two calls: the newest such handover at or below the signing
 *   generation is taken, as many times as it takes (usually once);
 * - a signer key the vault does not know is taught by its proof of possession
 *   (`register_key`, from Telos's `regfinkey` history), asked for only when
 *   one is missing; a policy the walk installs teaches its own keys.
 *
 * The root itself is chosen by src/savanna/root.ts: the frozen one, or a newer
 * one the proof is moved onto when the vault can no longer check the frozen
 * certificate. When no sequence the vault would take can be built, it says why
 * (`unavailable`) and gives no calls.
 */
import type { Rebranch } from '../savanna/rebranch.ts';
import type { Registration } from '../savanna/registrations.ts';
import { chooseRoot, signerIds, type RootCandidate, type SettleRoot } from '../savanna/root.ts';
import { heldAfter, MAX_WALK, type Handover, type Held } from '../savanna/walk.ts';
import type { WithdrawalArtifact } from '../savanna/withdrawalArtifact.ts';
import type { SubmitRootArgs } from '../savanna/withdrawalProof.ts';
import { handoverCalls, nearCallOf, proofArg, submitRootArgs, type NearCall } from './withdrawal.ts';

/** What the vault's views say of its Telos client; `seat` and `knows` take a raw key, bare hex. */
export type NearClientView = {
  generation: number;
  threshold: bigint;
  isTrusted: (mrootHex: string) => Promise<boolean>;
  seat: (rawHex: string) => Promise<{ generation: number; weight: bigint } | null>;
  knows: (rawHex: string) => Promise<boolean>;
};

/** A stored policy handover (src/savanna/walk.ts). */
export type NearHandover = Handover;

export type NearSettle = {
  root: SettleRoot;
  /** the generations the calls install on the way, oldest first */
  walk: number[];
  /** signer keys no policy and no history can teach the vault */
  unknownSigners: string[];
  /** why nothing the vault would take can be sent now; null when `calls` settle it */
  unavailable: string | null;
  calls: NearCall[];
};

const bare = (h: string) => h.replace(/^0x/, '').toLowerCase();

/** The held policy as the vault's views tell it: weights from its seats, against its own threshold. */
function heldByVault(view: NearClientView, rawOf: (id: string) => string | undefined): Held {
  return {
    generation: view.generation,
    carries: async (s) => {
      let weight = 0n;
      let blind = false;
      for (const id of signerIds(s)) {
        const raw = rawOf(id);
        if (!raw) {
          blind = true;
          continue;
        }
        const seat = await view.seat(raw);
        if (seat && seat.generation === view.generation) weight += seat.weight;
      }
      if (view.threshold > 0n && weight >= view.threshold) return true;
      return blind ? undefined : false;
    },
    knows: async (id) => {
      const raw = rawOf(id);
      return raw ? view.knows(raw) : false;
    },
  };
}

export async function planNearSettle(o: {
  vault: string;
  artifact: WithdrawalArtifact;
  domain: string;
  view: NearClientView;
  /** a key's raw form (bare hex) by its keccak id, from the policies the indexer holds */
  rawOf: (id: string) => string | undefined;
  /** the stored handovers after the vault's generation, any order */
  handovers: NearHandover[];
  /** roots to move the proof onto, and the move (src/savanna/root.ts) */
  candidates: RootCandidate[];
  move: (target: { mroot: string; block: number }) => Rebranch;
  /** Telos's `regfinkey` history; read only when a signer key is missing */
  registrations: () => Promise<Registration[]>;
  token: string;
  recipient: string | null;
  pastDeadline: boolean;
  /**
   * The last call, given the proof: by default the vault's `release` or
   * `expire`. The NEAR signer, whose Telos client is the vault's, ends with
   * `request` instead (src/chains/solana.ts).
   */
  final?: (proof: ReturnType<typeof proofArg>) => NearCall;
  /** The `wdlog`'s address width: 32 (NEAR, Solana) unless the route is EVM-shaped (Tron, 20). */
  width?: 20 | 32;
}): Promise<NearSettle> {
  const start = heldByVault(o.view, o.rawOf);
  const choose = (avoidFrozen: boolean, exclude?: ReadonlySet<string>) => chooseRoot({
    artifact: o.artifact, vaultGeneration: o.view.generation, domain: o.domain, carries: start.carries,
    isTrusted: o.view.isTrusted, candidates: o.candidates, move: o.move, avoidFrozen, exclude,
  });

  // Telos's key history, read once and only when a signer key is missing. When it cannot be read, a walk
  // that needs none of it still goes; one that does says why.
  let history: Promise<{ byId: Map<string, Registration>; error: string | null }> | undefined;
  const registered = async (id: string) => {
    history ??= o.registrations().then(
      (list) => ({ byId: new Map(list.map((r) => [bare(r.keyId), r])), error: null }),
      (err) => ({ byId: new Map(), error: (err as Error).message }),
    );
    return (await history).byId.get(id);
  };
  const historyError = async () => (history ? (await history).error : null);

  const plan = await settleOn(o, start, await choose(false), registered, historyError);
  // A root that cannot be settled on — the frozen one the walk cannot reach, or the first other one chosen —
  // does not end it: another may be, a trusted one or one the vault can check.
  // Moving onto a root does not prove the vault takes it, so each is planned in turn until one settles,
  // the first counted among them when it was another already (R4).
  if (!plan.unavailable || plan.root.trusted || plan.root.unavailable) return plan;
  const tried = new Set<string>(plan.root.moved ? [bare(plan.root.mroot)] : []);
  for (let i = tried.size; i < MAX_ROOTS; i++) {
    const other = await choose(true, tried);
    if (other.unavailable) break;
    const moved = await settleOn(o, start, other, registered, historyError);
    if (!moved.unavailable) return moved;
    tried.add(bare(other.mroot));
  }
  return plan;
}

/** How many other roots a frozen withdrawal is planned on before it is called unavailable: each is a rebranch. */
export const MAX_ROOTS = 8;

/** The calls that settle the withdrawal on `root`: the walk, the keys, the root unless trusted, then release / expire. */
async function settleOn(
  o: Parameters<typeof planNearSettle>[0],
  start: Held,
  root: SettleRoot,
  registered: (id: string) => Promise<Registration | undefined>,
  historyError: () => Promise<string | null>,
): Promise<NearSettle> {
  const proof = proofArg({ ...o.artifact, release: root.release }, o.width);
  const last = o.final
    ? o.final(proof)
    : o.pastDeadline
      ? nearCallOf(o.vault, 'expire', { proof })
      : nearCallOf(o.vault, 'release', { proof, token: o.token, recipient: o.recipient });
  // A key the history was asked for and could not be read is not proven missing: no owner's repair is
  // advised and no signer is named unknown, the history is the reason.
  const none = async (why: string, unknownSigners: string[] = [], walk: number[] = []): Promise<NearSettle> => {
    const error = await historyError();
    return error
      ? { root, walk, unknownSigners: [], unavailable: `Telos's regfinkey history could not be read (${error}) and a signer key only it may hold is needed: try again later`, calls: [] }
      : { root, walk, unknownSigners, unavailable: why, calls: [] };
  };
  if (root.unavailable) return none(root.unavailable);
  if (root.trusted) return { root, walk: [], unknownSigners: [], unavailable: null, calls: [last] };

  // Keys the vault must be taught before a certificate verifies, by proof of possession.
  const taught = new Set<string>();
  const teach = async (held: Held, s: SubmitRootArgs): Promise<{ learn: Registration[]; unknown: string[] }> => {
    const learn: Registration[] = [];
    const unknown: string[] = [];
    for (const id of signerIds(s)) {
      if (taught.has(id) || (await held.knows(id))) continue;
      const r = await registered(id);
      if (r) learn.push(r);
      else unknown.push(id);
    }
    return { learn, unknown };
  };
  const registerCalls = (learn: Registration[]) => learn.map((r) => {
    taught.add(bare(r.keyId));
    return nearCallOf(o.vault, 'register_key', {
      key: Buffer.from(r.raw).toString('base64'), pop: Buffer.from(r.pop).toString('base64'),
    });
  });

  const cert = root.submitRoot;
  const signing = Number(cert.finality.activeGeneration);
  const handovers = [...o.handovers].sort((a, b) => b.generation - a.generation);
  const calls: NearCall[] = [];
  const walk: number[] = [];
  let held = start;
  for (;;) {
    const carried = await held.carries(cert);
    const keys = carried === true ? await teach(held, cert) : undefined;
    if (keys && !keys.unknown.length) {
      calls.push(...registerCalls(keys.learn));
      break;
    }
    if (held.generation >= signing) {
      return keys
        ? await none(`signer keys of generation ${signing} are in no policy the vault can install and in no regfinkey history`, keys.unknown, walk)
        : await none(`the vault holds generation ${held.generation}, and the certificate's signers do not carry it`, [], walk);
    }
    if (walk.length === MAX_WALK) {
      return await none(`the vault holds generation ${held.generation} after ${MAX_WALK} handovers; generation ${signing} signed`, [], walk);
    }
    // The newest handover up to the signing generation that the held seats carry and whose keys can be taught.
    let step: { h: NearHandover; learn: Registration[] } | undefined;
    for (const h of handovers) {
      if (h.generation <= held.generation || h.generation > signing) continue;
      if ((await held.carries(h.submitRoot)) !== true) continue;
      const need = await teach(held, h.submitRoot);
      if (need.unknown.length) continue;
      step = { h, learn: need.learn };
      break;
    }
    if (!step) {
      return await none(`no stored handover after generation ${held.generation} is signed by enough of its seats; ` +
        'the owner\'s set_policy is the repair', [], walk);
    }
    calls.push(...registerCalls(step.learn), ...handoverCalls(o.vault, step.h.submitRoot));
    walk.push(step.h.generation);
    held = heldAfter(held, step.h);
  }
  calls.push(nearCallOf(o.vault, 'submit_root', submitRootArgs(cert)), last);
  return { root, walk, unknownSigners: [], unavailable: null, calls };
}
