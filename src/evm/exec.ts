/**
 * Execution-layer JSON-RPC.
 *
 * Every call goes through here so the fallback across a chain's endpoints applies
 * to every lookup a proof depends on — a call that reached only one node is a call
 * that can be answered "no" by a node which simply pruned the data.
 *
 * The endpoints used to be global configuration, which was true while one process
 * followed one chain. It stopped being true when one instance had to follow two:
 * the second follower would have quietly asked the first chain's nodes about the
 * second chain's blocks and been told, correctly, that they do not exist. So the
 * list is a parameter now, defaulting to the active chain's so nothing that reads
 * it implicitly had to change.
 *
 * Which endpoint goes first, and which sit out a refusal: net/rotation.ts.
 */
import { keccak_256 } from '@noble/hashes/sha3';

import { jsonRpc, HttpError } from '../net/fetchJson.ts';
import { EXEC_URLS } from '../config.ts';
import { inTurn, openEndpoints, parkEndpoint, parkMethod } from '../net/rotation.ts';

/**
 * A 401/403 is the method's (publicnode's BSC receipts), a 429 or 5xx the
 * endpoint's; see net/rotation.ts.
 */
function park(url: string, method: string, err: unknown): void {
  if (!(err instanceof HttpError)) return;
  if (err.status === 401 || err.status === 403) parkMethod(url, method);
  else if (err.status === 429 || err.status >= 500) parkEndpoint(url);
}

/**
 * One call, answered by the first endpoint in turn that has the data.
 *
 * `null` is not an answer: a node that pruned a receipt returns it, and the next
 * node may still have it.
 */
export async function execRpc(method: string, params: unknown[], urls: string[] = EXEC_URLS): Promise<any> {
  let lastError: unknown = null;
  for (const url of inTurn(urls, method)) {
    try {
      const result = await jsonRpc(url, method, params);
      if (result !== null && result !== undefined) return result;
    } catch (err) {
      lastError = err;
      park(url, method, err);
    }
  }
  if (lastError) throw lastError;
  return null;
}

/**
 * The head every endpoint agrees exists.
 *
 * Asking one node for the head and another for logs up to it is a race the
 * second node loses: it answers `block range extends beyond current head`, and
 * a scanner that treats that as a failure stops advancing. Nodes are seconds
 * apart, so the lowest head is the one a multi-endpoint read can safely name.
 */
export async function execHead(urls: string[] = EXEC_URLS): Promise<number> {
  const heads: number[] = [];
  for (const url of openEndpoints(urls, 'eth_blockNumber')) {
    try {
      heads.push(Number(await jsonRpc(url, 'eth_blockNumber', [])));
    } catch (err) {
      // A node that will not answer does not get a vote.
      park(url, 'eth_blockNumber', err);
    }
  }
  if (!heads.length) throw new Error('no execution endpoint answered eth_blockNumber');
  return Math.min(...heads);
}

/**
 * `eth_getLogs`, with `confirmEmpty` deciding what an empty answer means.
 *
 * A node that has pruned its log index for a range does not say so. It answers
 * `[]`, and an empty array is indistinguishable from "nothing happened there" —
 * which is worse than the `null` a pruned receipt returns, because `null` at
 * least looks like an absence. Measured on Sepolia: for the block that released
 * withdrawal 1, one public endpoint returned no logs while another returned the
 * event, and the receipt for that transaction carried it on both. So a search
 * through history passes `confirmEmpty` and keeps asking until somebody has it.
 *
 * At the head there is nothing to have pruned, and almost every poll is empty.
 * Confirming those with a second request doubles the traffic of a scanner that
 * never stops running, in exchange for a fact nobody doubted — which is how the
 * rotation's second endpoint reached its rate limit. There, one clean answer is
 * the answer.
 *
 * Either way an endpoint that errors while another answered is not a failure.
 * Heads drift by a block between nodes, and a scan that stops on the laggard's
 * complaint leaves settled crossings looking open.
 *
 * Taking endpoints in turn is safe here because `execHead` answers with the
 * lowest head of all of them: every open endpoint already has the range asked.
 */
export async function execLogs(
  filter: unknown,
  opts: { confirmEmpty?: boolean } = {},
  urls: string[] = EXEC_URLS,
): Promise<any[]> {
  let answered = false;
  let lastError: unknown = null;

  for (const url of inTurn(urls, 'eth_getLogs')) {
    try {
      const logs = await jsonRpc(url, 'eth_getLogs', [filter]);
      if (!Array.isArray(logs)) continue;
      answered = true;
      if (logs.length || !opts.confirmEmpty) return logs;
    } catch (err) {
      lastError = err;
      park(url, 'eth_getLogs', err);
    }
  }
  if (!answered && lastError) throw lastError;
  return [];
}

/**
 * One chain's endpoints, bundled.
 *
 * A follower holds one of these instead of reaching for the module's functions,
 * which is the whole difference between two followers in one process and two
 * followers asking the same nodes about different chains.
 */
export type Exec = {
  urls: string[];
  rpc(method: string, params: unknown[]): Promise<any>;
  head(): Promise<number>;
  logs(filter: unknown, opts?: { confirmEmpty?: boolean }): Promise<any[]>;
};

export const execFor = (urls: string[]): Exec => ({
  urls,
  rpc: (method, params) => execRpc(method, params, urls),
  head: () => execHead(urls),
  logs: (filter, opts) => execLogs(filter, opts, urls),
});

/** The active chain's, for everything that predates the parameter. */
export const activeExec: Exec = execFor(EXEC_URLS);

/**
 * A function selector: the first four bytes of keccak(signature).
 *
 * Here rather than beside each caller because three modules had already computed
 * it for themselves, identically, and a fourth was about to. `eth_call` is the
 * only thing it is ever used for, which is what makes this its home.
 */
export const selector = (signature: string): string =>
  '0x' + Buffer.from(keccak_256(new TextEncoder().encode(signature))).toString('hex').slice(0, 8);
