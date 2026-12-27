/**
 * Alcor's account factories: a transfer paid to one with a request in its memo
 * makes an account and hands it what was paid above the fee
 * (alcor-bridge docs/ACCOUNT-FACTORY.md). The money ends with the account it
 * made, not with the factory, so the feed names that account.
 */

import { uint64ToName } from '../../src/proof/pack.ts';

/** The factory on each chain that has one, by registry id. */
export const FACTORIES: Readonly<Record<string, string>> = { telos: 'ac', wax: 'al', xpr: 'ac.alcor' };

/** Whether `recipient` is the account factory on `chain`. */
export const isFactory = (chain: string | null, recipient: string | null): boolean =>
  !!chain && !!recipient && FACTORIES[chain] === recipient;

const NAME = /^[a-z1-5.]{1,12}$/;

/**
 * The account a factory's request names: the text form
 * `<account>:<owner key>:<active key>`, or the digits-only one — the name as a
 * uint64 in its first 20 of 108 digits. A memo the bridge carried may have the
 * way back after it (`…|56:0x…`): only the part before is the request. Null for
 * a memo that names none.
 */
export function requestedAccount(memo: string | null): string | null {
  const request = (memo ?? '').split('|')[0].trim();
  if (/^\d{108}$/.test(request)) {
    const name = uint64ToName(BigInt(request.slice(0, 20)));
    return NAME.test(name) ? name : null;
  }
  const [account, ...keys] = request.split(':');
  return keys.length === 2 && NAME.test(account) ? account : null;
}

/** What a transfer paid to `recipient` on `chain` makes: the account its request names, or null for no factory. */
export function signupOf(
  chain: string | null,
  recipient: string | null,
  memo: string | null,
): { account: string | null; factory: string } | null {
  return isFactory(chain, recipient) ? { account: requestedAccount(memo), factory: recipient! } : null;
}
