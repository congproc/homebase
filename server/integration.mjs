// Reliability primitive for external integrations: timeout, validation, jittered backoff, and circuit breaker.

function reasonOf(err) {
  if (err && typeof err === 'object') {
    if ('name' in err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'timeout';
    if ('status' in err && typeof err.status === 'number' && Number.isFinite(err.status) && err.status > 0) return `http ${err.status}`;
    if ('message' in err && typeof err.message === 'string' && err.message.trim()) return err.message.trim().slice(0, 120);
  }
  const text = String(err ?? '').trim();
  return text ? text.slice(0, 120) : 'error';
}

export function createIntegration({
  name,
  collect,
  timeoutMs = 10000,
  baseBackoffMs = 30000,
  maxBackoffMs = 1800000,
  failureThreshold = 3,
  staleAfterMs = Infinity,
  validate = _v => true,
  softFailure = _v => null,
  now = Date.now,
  random = Math.random,
}) {
  let good = null;
  let failures = 0;
  let reason = null;
  let nextAttemptAt = null;
  let openedAt = null;
  let inflight = null;

  function buildHealth(t) {
    const circuit = failures < failureThreshold ? 'closed' : (nextAttemptAt !== null && t >= nextAttemptAt ? 'half-open' : 'open');
    const state = good === null ? 'unavailable' : failures === 0 ? 'healthy' : (t - good.at > staleAfterMs ? 'stale' : 'degraded');
    const source = good === null ? 'none' : failures === 0 ? 'live' : 'cache';
    return {name, state, source, asOf: good ? good.at : null, failures, reason, nextAttemptAt, circuit};
  }

  function recordFailure(failReason, finishedAt, overrideValue = null, isSoft = false) {
    failures += 1;
    reason = failReason;
    if (failures >= failureThreshold) openedAt = finishedAt;
    const raw = baseBackoffMs === 0 ? 0 : Math.min(maxBackoffMs, baseBackoffMs * 2 ** (failures - 1));
    nextAttemptAt = finishedAt + Math.round(raw * (0.5 + random() / 2));
    return {value: isSoft ? (overrideValue ?? null) : (good?.value ?? null), health: buildHealth(finishedAt)};
  }

  async function invokeCollect() {
    // A referenced timer (unlike AbortSignal.timeout) keeps the process alive, so a hung
    // collector always times out instead of the event loop exiting with the run pending.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('timeout'), {name: 'TimeoutError'})), timeoutMs);
    const {signal} = controller;
    let onAbort = () => {};
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason ?? Object.assign(new Error('timeout'), {name: 'TimeoutError'}));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, {once: true});
    });
    let collectPromise;
    try {
      collectPromise = Promise.resolve(collect({signal}));
    } catch (err) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      throw err;
    }
    collectPromise.catch(() => {});
    abortPromise.catch(() => {});
    try {
      return await Promise.race([collectPromise, abortPromise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function execute() {
    let value;
    try {
      value = await invokeCollect();
    } catch (err) {
      return recordFailure(reasonOf(err), now());
    }
    let valid = false;
    try {
      valid = Boolean(validate(value));
    } catch {
      valid = false;
    }
    if (!valid) return recordFailure('schema', now());
    let softReason = null;
    try {
      softReason = softFailure(value);
    } catch (err) {
      return recordFailure(reasonOf(err), now());
    }
    if (typeof softReason === 'string' && softReason.trim()) {
      return recordFailure(softReason.trim().slice(0, 120), now(), value, true);
    }
    const finishedAt = now();
    good = {value, at: finishedAt};
    failures = 0;
    reason = null;
    nextAttemptAt = null;
    openedAt = null;
    return {value: good.value ?? null, health: buildHealth(finishedAt)};
  }

  function run({force = false} = {}) {
    if (inflight) return inflight;
    const t = now();
    const inBackoff = nextAttemptAt !== null && t < nextAttemptAt;
    const forceBlocked = failures >= failureThreshold && openedAt !== null && t < openedAt + baseBackoffMs;
    if (inBackoff && (!force || forceBlocked)) {
      return Promise.resolve({value: good?.value ?? null, health: buildHealth(t)});
    }
    inflight = execute().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    run,
    health: () => buildHealth(now()),
    lastGood: () => (good ? {value: good.value, at: good.at} : null),
  };
}
