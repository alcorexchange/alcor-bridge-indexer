/**
 * The parked deposits a block holds (`blocked_row` in ethbridge111).
 *
 * `forward` and `bounce` refuse a deposit whose depositor or beneficiary is
 * blocked: it waits for the owner to `seize` or `unblock` it, never for the
 * relayer. Holding it is the block doing its job, not an incident, so the held
 * alarm on `/health` leaves it out.
 *
 * Read from the ledger each time it is asked: the tables are small, and a block
 * placed a second ago has to count.
 */
import { getTableRows } from '../../src/net/antelope.ts';
import { hexToName } from '../../src/proof/pack.ts';
import type { IndexerConfig } from './config.ts';
import { depositKey } from './db.ts';

/** Telos's own accounts are blocked under this domain, which no route has. */
const LOCAL_DOMAIN = '0';

/** An Antelope name, packed: eight bytes of hex. */
const NAME_HEX_LENGTH = 16;

type ParkedRow = { nonce: number | string; beneficiary: string; refund_to: string };

/** The keys (`d:<domain>:<nonce>`) of the deposits parked on `domains` that a block holds. */
export async function heldByBlock(cfg: IndexerConfig, domains: Iterable<string>): Promise<Set<string>> {
  const bridge = cfg.savanna.accounts.bridge;
  const blocked = async (domain: string): Promise<Set<string>> => {
    const rows = await getTableRows<{ address: string }>(cfg.savanna, { code: bridge, scope: domain, table: 'blocked' });
    return new Set(rows.map((r) => r.address.toLowerCase()));
  };

  const accounts = new Set(
    [...(await blocked(LOCAL_DOMAIN))].filter((a) => a.length === NAME_HEX_LENGTH).map(hexToName),
  );
  const held = new Set<string>();
  for (const domain of new Set(domains)) {
    const [parked, addresses] = await Promise.all([
      getTableRows<ParkedRow>(cfg.savanna, { code: bridge, scope: domain, table: 'parked' }),
      blocked(domain),
    ]);
    for (const r of parked) {
      if (addresses.has(r.refund_to.toLowerCase()) || accounts.has(r.beneficiary)) held.add(depositKey(domain, r.nonce));
    }
  }
  return held;
}
