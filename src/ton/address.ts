/**
 * A TON recipient as Telos spells it: `0x` and the 64 hex digits of the
 * account, from any of its forms — `UQ…`/`EQ…`, `0:…`, or that `0x` form.
 */
import { Address } from '@ton/core';

/** Why `text` is not a TON account the bridge can pay. */
export class TonAddressError extends Error {}

/**
 * The account `text` names, `0x` + 64 lowercase hex. Only on the basechain:
 * the vault pays the hash on workchain 0, so a masterchain address would be
 * paid at another account.
 */
export function tonAccount(text: string): string {
  if (/^0x[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase();
  let a: Address;
  try {
    a = Address.parse(text);
  } catch {
    throw new TonAddressError(`${text} is not a TON address`);
  }
  if (a.workChain !== 0) throw new TonAddressError(`${text} is on workchain ${a.workChain}: the bridge pays TON on the basechain only`);
  return `0x${a.hash.toString('hex')}`;
}
