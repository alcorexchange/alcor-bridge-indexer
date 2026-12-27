/**
 * NEAR JSON-RPC: every call the bridge makes to NEAR, reads and sends alike.
 *
 * Endpoints take turns (net/rotation.ts): every NEAR call of the host used to go
 * to the first one, FastNear, until it refused, and on 2026-11-29 it rate-limited
 * the host for hours while the rest of the list was a dry BlockPI and a free dRPC
 * that cuts `send_tx`. A rate limit parks the endpoint for a minute; a method it
 * does not serve (dRPC and ZAN have no light-client methods) parks it for that
 * method for an hour.
 *
 * A node's answer about the chain (no such account, block, key…) is not its
 * fault: it is what the caller hears, even if every endpoint after it is down.
 * The rest are still asked: a lagging node may not know an account made a
 * moment ago, a pruned one a block an archival one keeps.
 */
import { shownUrl } from '../net/fetchJson.ts';
import { inTurn, parkEndpoint, parkMethod } from '../net/rotation.ts';

const TIMEOUT_MS = 20_000;

/** What an error object says about the node that sent it. */
type Verdict = 'answer' | 'refused' | 'busy';

/**
 * nearcore's own errors carry a `name` and a `cause`: HANDLER_ERROR is about the
 * chain, and so is a request it could not take (but not a method it does not
 * have, METHOD_NOT_FOUND). A
 * gateway's carry a code and a message: a method it does not serve, a key not
 * allowed on NEAR, dRPC's free plan cutting a long wait (code 30, `send_tx`) are
 * refusals of that method; anything else (rate limits, an empty balance, an
 * outage) is the endpoint being busy.
 */
function verdictOf(status: number, error: any): Verdict {
  if (error?.cause?.name === 'METHOD_NOT_FOUND') return 'refused';
  if (error?.name === 'HANDLER_ERROR' || error?.name === 'REQUEST_VALIDATION_ERROR' || error?.cause?.name) return 'answer';
  if (status === 401 || status === 403 || error?.code === -32601) return 'refused';
  if (/method|not allowed|api key|timeout on the free plan/i.test(String(error?.message ?? ''))) return 'refused';
  return 'busy';
}

class Fault extends Error {
  verdict: Verdict;

  constructor(verdict: Verdict, message: string) {
    super(message);
    this.verdict = verdict;
  }
}

/** Per endpoint, what it answered since the last report: the load each provider carries. */
const tally = new Map<string, Record<'ok' | Verdict, number>>();
const REPORT_MS = 60 * 60_000;

function count(url: string, what: 'ok' | Verdict): void {
  const key = shownUrl(url);
  const t = tally.get(key) ?? { ok: 0, answer: 0, busy: 0, refused: 0 };
  t[what] += 1;
  tally.set(key, t);
}

setInterval(() => {
  if (!tally.size) return;
  const line = [...tally].map(([url, t]) => `${url} ok ${t.ok}, chain ${t.answer}, busy ${t.busy}, refused ${t.refused}`).join('; ');
  console.log(`[near-rpc] last hour: ${line}`);
  tally.clear();
}, REPORT_MS).unref();

async function ask(url: string, method: string, params: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await res.json().catch((e: Error) => {
    throw new Fault(res.status === 401 || res.status === 403 ? 'refused' : 'busy', `HTTP ${res.status}, ${e.message}`);
  });
  if (j.error) throw new Fault(verdictOf(res.status, j.error), `${method}: ${JSON.stringify(j.error).slice(0, 400)}`);
  if (j.result === undefined) throw new Fault('busy', `HTTP ${res.status}, no result: ${JSON.stringify(j).slice(0, 200)}`);
  return j.result;
}

export async function nearRpc(urls: string[], method: string, params: unknown): Promise<any> {
  let answer: Error | undefined;
  const faults: string[] = [];
  for (const url of inTurn(urls, method)) {
    try {
      const result = await ask(url, method, params);
      count(url, 'ok');
      return result;
    } catch (e) {
      // A timeout, a refused connection, a body that is not JSON: the endpoint's trouble.
      const verdict = e instanceof Fault ? e.verdict : 'busy';
      count(url, verdict);
      if (verdict === 'answer') {
        answer ??= e as Error;
        continue;
      }
      if (verdict === 'refused') parkMethod(url, method);
      else parkEndpoint(url);
      faults.push(`${shownUrl(url)}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  if (answer) throw answer;
  throw new Error(`${method}: no NEAR endpoint answered (${faults.join('; ')})`);
}

/** A view method's JSON result. */
export async function nearView<T>(urls: string[], account: string, method: string, args: unknown = {}): Promise<T> {
  const r = await nearRpc(urls, 'query', {
    request_type: 'call_function',
    finality: 'final',
    account_id: account,
    method_name: method,
    args_base64: Buffer.from(JSON.stringify(args)).toString('base64'),
  });
  return JSON.parse(Buffer.from(r.result).toString('utf8')) as T;
}
