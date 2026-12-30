/** `/v1/handovers`: Telos's finalizer-policy handovers, for a light client that lags. */

import { handoverCalls } from '../../../src/near/withdrawal.ts';
import { handoverMessages } from '../../../src/ton/withdrawal.ts';
import { namesClaimed } from '../../../src/savanna/withdrawalProof.ts';
import { installPolicyCall, submitRootCall } from '../../../src/sui/withdrawal.ts';
import { status } from './cache.ts';
import type { Deps } from './deps.ts';
import { exact, fail, intParam, json, type Route } from './http.ts';
import { firstNearVault } from './near.ts';
import { firstTonVault } from './ton.ts';

export const handoverRoutes: Route[] = [
  {
    shown: '/v1/handovers?after=<generation>[&limit=50] | ?generations=<g>,<g>…',
    match: exact('/v1/handovers'),
    handle: async ({ deps, q }) => {
      const picked = q.get('generations');
      if (picked !== null) {
        const generations = generationList(picked);
        if (!generations) return fail(400, 'INVALID_REQUEST', '`generations` is a comma-separated list of up to 20 generations');
        const stored = generations.map((g) => {
          const h = deps.store.getHandover(g);
          return h && { generation: g, ...h };
        });
        return json(200, await handovers(deps, stored), 30);
      }
      const after = intParam(q, 'after', 0, 2 ** 32) ?? 0;
      return json(200, await handovers(deps, deps.store.handoversAfter(after, intParam(q, 'limit', 1, 100) ?? 50)), 30);
    },
  },
];

/** `<g>,<g>…`: up to 20 generations, oldest first; null for anything else. */
function generationList(text: string): number[] | null {
  const parts = text.split(',');
  if (!parts.length || parts.length > 20 || parts.some((p) => !/^\d{1,10}$/.test(p))) return null;
  const list = [...new Set(parts.map(Number))].sort((a, b) => a - b);
  return list.every((g) => g <= 2 ** 32) ? list : null;
}

/**
 * Telos's finalizer-policy handovers, stored as they happen: what a light
 * client that lags walks when a certificate no longer verifies on it, oldest
 * first. A proof's `catchUp` names exactly the ones to walk
 * (`?generations=…`); `?after=` lists them all. A generation whose handover
 * could not be built is missing from the list.
 */
async function handovers(deps: Deps, stored: ({ generation: number; body: string } | undefined)[]) {
  // On an instance that shows Sui, each handover also as the two Move calls
  // that walk the Sui client over it.
  const sui = deps.cfg.sui?.length
    ? ((await status(deps)).sources as any[]).find((x) => x.kind === 'sui')?.contracts
    : undefined;
  // And on one that shows NEAR, as the two function calls on the vault (which holds its Telos client).
  const nearVault = await firstNearVault(deps);
  // And on one that shows TON, as the two messages a wallet sends the vault.
  const tonVault = await firstTonVault(deps);
  // One stored without its claimed block is taken by no client: missing, like one never built.
  const rows = stored.filter((h) => h !== undefined).map((h) => JSON.parse(h.body)).filter((body) => namesClaimed(body.submitRoot)).map((body) => {
    return {
      ...body,
      ...(nearVault ? { nearCalls: handoverCalls(nearVault, body.submitRoot) } : {}),
      ...(tonVault ? { tonMessages: handoverMessages(tonVault, body.submitRoot) } : {}),
      ...(sui?.package && sui.telosClient
        ? {
            suiCalls: [
              submitRootCall(sui.package, sui.telosClient, body.submitRoot),
              installPolicyCall(sui.package, sui.telosClient, body.submitRoot.pending.policy),
            ],
          }
        : {}),
    };
  });
  return { handovers: rows, count: rows.length };
}
