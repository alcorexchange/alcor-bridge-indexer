/**
 * A value that is expensive to read from chains and changes slowly.
 *
 * Recomputed at most every `ttlMs`, and never twice at once: a burst of
 * requests arriving together while it is stale shares one computation instead
 * of each sending its own round of RPC calls.
 *
 * `ttlMs` may depend on the value. A read that came back partial — one chain
 * did not answer — is worth keeping only briefly: held for the full time, one
 * failed request turns into a minute of wrong numbers for every visitor.
 *
 * With `staleMs`, a value up to that much past its time is still answered at
 * once while the next one is computed behind it: no caller waits out the
 * recompute. Past that, or with no value yet, callers wait for it as without.
 * A recompute that fails behind a stale answer is logged, and the next call
 * tries again.
 */
export function memo<T>(
  ttlMs: number | ((value: T) => number),
  compute: () => Promise<T>,
  { staleMs = 0 }: { staleMs?: number } = {},
): () => Promise<T> {
  let cached: { until: number; value: T } | null = null;
  let inflight: Promise<T> | null = null;
  return () => {
    if (cached && Date.now() < cached.until) return Promise.resolve(cached.value);
    inflight ??= compute()
      .then((value) => {
        const ttl = typeof ttlMs === 'function' ? ttlMs(value) : ttlMs;
        cached = { until: Date.now() + ttl, value };
        return value;
      })
      .finally(() => {
        inflight = null;
      });
    if (cached && Date.now() < cached.until + staleMs) {
      inflight.catch((err: Error) => console.warn(`memo: recompute behind a stale value failed: ${err.message}`));
      return Promise.resolve(cached.value);
    }
    return inflight;
  };
}

/**
 * `ask`, each answer it gives that `keep` accepts held for `ttlMs` under its
 * arguments; any other answer, or a failure, is asked again next time. Callers
 * asking the same thing together share one call.
 */
export function remembered<A extends (string | number)[], T>(
  ttlMs: number,
  keep: (value: T) => boolean,
  ask: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  const answers = new Map<string, { until: number; value: Promise<T> }>();
  return (...args) => {
    const key = args.join(' ');
    const now = Date.now();
    const hit = answers.get(key);
    if (hit && now < hit.until) return hit.value;
    // What is past its time goes before a new answer is held: the map never outgrows what is asked within ttlMs.
    for (const [k, a] of answers) if (now >= a.until) answers.delete(k);
    const value = ask(...args);
    answers.set(key, { until: now + ttlMs, value });
    const forget = () => { if (answers.get(key)?.value === value) answers.delete(key); };
    value.then((v) => { if (!keep(v)) forget(); }, forget);
    return value;
  };
}
