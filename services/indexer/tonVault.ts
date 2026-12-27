/**
 * The TON half of each crossing, from the vault's own logs; and which TON
 * account the vault is.
 *
 * On Telos the route's vault is the vault's 256-bit basechain address itself;
 * the route's gateway (`tongateway::config.vault`) holds the same bytes, and a
 * gateway naming another account is an error, not a vault.
 *
 * The Telos half of a crossing comes from the stream, as on every route. What
 * only TON knows is written here — the TON transaction of a deposit, and a
 * withdrawal's end: `released` (paid; nothing on Telos will ever say so) or
 * `voided` (expired; the TON relayer proves it and the ledger's refund ends the
 * row). The vault's transactions are read from toncenter in logical-time order;
 * nothing here moves money, it only labels rows. The cursor (a logical time) is
 * kept in the store.
 */
import { getTableRows } from '../../src/net/antelope.ts';
import { uint64ToName } from '../../src/proof/pack.ts';
import { tonVaultTxs } from '../../src/ton/logs.ts';
import type { IndexerConfig, TonConfig } from './config.ts';
import { depositKey, withdrawalKey, type Store } from './db.ts';

export type TonRoute = {
  /** The vault's raw address, `0:<hex>`. */
  vault: string;
  /** Its 64 hex digits: the route's vault on Telos. */
  address: string;
  gateway: string;
  lightClient: string;
};

const routes = new Map<string, { at: number; route: Promise<TonRoute | undefined> }>();

/** The vault the ledger's route to `domain` names, checked against its gateway; undefined while there is no route. */
export function tonRouteOf(cfg: IndexerConfig, domain: string): Promise<TonRoute | undefined> {
  const hit = routes.get(domain);
  if (hit && Date.now() - hit.at < 60_000) return hit.route;
  const route = (async () => {
    const all = await getTableRows<any>(cfg.savanna, { code: cfg.accounts.bridge, table: 'routes' });
    const r = all.find((x) => String(x.domain) === domain);
    if (!r) return undefined;
    const gateway = String(r.gateway);
    const [g] = await getTableRows<any>(cfg.savanna, { code: gateway, scope: gateway, table: 'config', limit: 1 });
    if (!g?.vault) throw new Error(`ton: the gateway ${gateway} names no vault`);
    const address = String(r.vault).replace(/^0x/, '').toLowerCase();
    if (String(g.vault).toLowerCase() !== address) {
      throw new Error(`ton: the gateway ${gateway} names ${g.vault}, which is not the route's vault ${address}`);
    }
    return { vault: `0:${address}`, address, gateway, lightClient: String(g.light_client) };
  })();
  route.catch(() => routes.delete(domain));
  routes.set(domain, { at: Date.now(), route });
  return route;
}

/** Read the vault's new transactions since the stored cursor and write what their logs say; how many were applied. */
export async function followTonVault(cfg: IndexerConfig, store: Store, ton: TonConfig): Promise<number> {
  const domain = ton.chain.domain;
  const route = await tonRouteOf(cfg, domain);
  if (!route) return 0;
  const cursorKey = `ton:${ton.chain.id}:${route.address}:lt`;

  let applied = 0;
  for (;;) {
    const page = await tonVaultTxs(ton.center, route.vault, store.getMeta(cursorKey) ?? '0');
    for (const t of page) {
      for (const log of t.logs) {
        if (log.kind === 'deposit') {
          store.upsertTransfer({
            key: depositKey(domain, Number(log.nonce)),
            direction: 'deposit',
            ref: Number(log.nonce),
            // The credit on Telos moves it on; `seen` never moves a row backwards.
            status: 'seen',
            domain,
            token: log.token,
            account: uint64ToName(log.telosTo),
            evm_address: `0x${log.from}`,
            amount: log.canonical.toString(),
            memo: log.memo.length ? log.memo.toString('utf8') : undefined,
            src_tx: t.hash,
            src_trace: t.trace,
            src_block: t.block.seqno,
            firstSeen: { block: t.block.seqno, time: t.now },
          });
          applied++;
        } else {
          store.upsertTransfer({
            key: withdrawalKey(String(log.id)),
            direction: 'withdrawal',
            ref: Number(log.id),
            // An expiry is not the end: the ledger's refund is, read from the stream.
            status: log.kind === 'released' ? 'released' : 'expired',
            firstSeen: { block: 0, time: t.now },
            dst_block: t.block.seqno,
            dst_time: t.now,
            dst_tx: t.hash,
          });
          console.log(`[ton] withdrawal ${log.id} ${log.kind === 'released' ? 'released' : 'expired'} (tx ${t.hash})`);
          applied++;
        }
      }
      // Every write above is an upsert: a crash before the cursor moves re-reads the page.
      store.setMeta(cursorKey, t.lt);
    }
    if (page.length < 100) return applied;
  }
}
