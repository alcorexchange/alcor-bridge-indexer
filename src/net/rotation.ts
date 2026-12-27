/**
 * Which endpoint of a list a call goes to first, and which are left out for a while.
 *
 * Shared by every chain's JSON-RPC (EVM in evm/exec.ts, NEAR in near/rpc.ts):
 * refusing is a property of an endpoint, not of whoever asked, so `parked` is
 * one map for the process.
 *
 * A gateway that answers 429 means it, and asking it again on the next poll is
 * how one refusal becomes a steady stream of them. Parking costs redundancy,
 * which is why the wait is short and why an exhausted rotation ignores it — a
 * node that might refuse still beats no node at all.
 *
 * A rate limit is the endpoint's, so it parks the endpoint. A refused method is
 * often the method's alone: publicnode serves BSC logs but answers a receipt a
 * few blocks old with 403 "archive requests require a personal token"; dRPC and
 * ZAN serve NEAR blocks and views but not its light-client methods. So a refusal
 * parks the endpoint for that method only.
 */
const parked = new Map<string, number>();

/**
 * How long a refusal keeps an endpoint out of the rotation.
 *
 * A rate limit passes, so the wait is short. A refused method does not: Blast
 * API answered 403 with "no longer available" on every call for two days and was
 * asked again every single poll. A dead host should cost one request an hour,
 * not one per poll.
 */
export const PARK_MS = 60_000;
export const PARK_REFUSED_MS = 60 * 60_000;

const refusalKey = (url: string, method: string) => `${method} ${url}`;

/** A rate limit, an outage: the endpoint is left out of every call for a minute. */
export function parkEndpoint(url: string): void {
  parked.set(url, Date.now() + PARK_MS);
}

/** A method the endpoint does not serve: left out of calls to that method for an hour. */
export function parkMethod(url: string, method: string): void {
  parked.set(refusalKey(url, method), Date.now() + PARK_REFUSED_MS);
}

export function openEndpoints(urls: string[], method: string): string[] {
  const now = Date.now();
  const isOpen = (url: string) =>
    (parked.get(url) ?? 0) <= now && (parked.get(refusalKey(url, method)) ?? 0) <= now;
  const open = urls.filter(isOpen);
  return open.length ? open : urls;
}

/**
 * Where the next call to a list starts.
 *
 * Endpoints used to be asked in order, so every call went to the first until it
 * refused, and the list drained free tiers one after another: on 2026-10-27 all
 * four BSC archive providers were out of quota at once, and on 2026-11-29 FastNear
 * rate-limited the host while every NEAR call still went to it first. Starting
 * each call one endpoint further spreads the load over every open endpoint; the
 * rest of the list still stands behind it as fallback.
 */
const turns = new Map<string, number>();

export function inTurn(urls: string[], method: string): string[] {
  const open = openEndpoints(urls, method);
  if (open.length < 2) return open;
  const key = urls.join(' ');
  const turn = turns.get(key) ?? 0;
  turns.set(key, turn + 1);
  const start = turn % open.length;
  return [...open.slice(start), ...open.slice(0, start)];
}
