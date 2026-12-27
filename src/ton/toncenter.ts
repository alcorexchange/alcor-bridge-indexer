/**
 * toncenter's HTTP APIs: v2 for the masterchain (signatures, config parameters,
 * shard proofs, get-methods), v3 for an account's transactions. Read-only;
 * nothing it says is trusted where it matters — every proof is checked on Telos.
 */

/**
 * A number on a get-method's stack as toncenter v2 spells it: hex, a negative
 * one with the sign in front (`-0x1`, TVM's true), which `BigInt` refuses.
 */
export function tonNumber(v: unknown): bigint {
  const s = String(v);
  return s.startsWith('-') ? -BigInt(s.slice(1)) : BigInt(s);
}

/**
 * toncenter's v2 and v3, one request at a time: without an API key it allows
 * about one a second, with one about ten. Retried on transport errors and on
 * toncenter's own "try again".
 */
export class Toncenter {
  private last = 0;
  private readonly gapMs: number;
  private readonly base: string;
  private readonly apiKey?: string;
  constructor(base: string, apiKey?: string) {
    this.base = base;
    this.apiKey = apiKey;
    this.gapMs = apiKey ? 110 : 1100;
  }

  private async get(url: string, post?: unknown): Promise<any> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = this.last + this.gapMs * (attempt + 1) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.last = Date.now();
      try {
        const headers: Record<string, string> = { ...(this.apiKey ? { 'X-API-Key': this.apiKey } : {}), ...(post ? { 'Content-Type': 'application/json' } : {}) };
        const r = await fetch(url, { method: post ? 'POST' : 'GET', headers, body: post ? JSON.stringify(post) : undefined, signal: AbortSignal.timeout(30_000) });
        const j: any = await r.json();
        if (j.ok === false || j.error) throw new Error(`${url.split('?')[0]}: ${JSON.stringify(j.error ?? j).slice(0, 200)}`);
        return j.result ?? j;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError;
  }

  v2(method: string, q: Record<string, string | number> = {}): Promise<any> {
    return this.get(`${this.base}/v2/${method}?${query(q)}`);
  }
  v3(path: string, q: Record<string, string | number> = {}): Promise<any> {
    return this.get(`${this.base}/v3/${path}?${query(q)}`);
  }
  /** Hand a signed external message (base64 BOC) to the network: accepted is not executed. */
  sendBoc(boc: string): Promise<any> {
    return this.get(`${this.base}/v2/sendBoc`, { boc });
  }
  /**
   * A get-method of `address`, its integer arguments in order: the exit code and
   * the stack as toncenter v2 gives it — `["num", "0x…"]`, `["cell", { bytes }]`.
   */
  async run(address: string, method: string, args: bigint[] = []): Promise<{ exitCode: number; stack: [string, any][] }> {
    const r = await this.get(`${this.base}/v2/runGetMethod`, { address, method, stack: args.map((a) => ['num', `0x${a.toString(16)}`]) });
    return { exitCode: Number(r.exit_code), stack: r.stack ?? [] };
  }
}

const query = (q: Record<string, string | number>) => new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));
