// Unit tests for the external integration reliability primitive.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createIntegration} from '../server/integration.mjs';

test('initial health is unavailable and success path populates live health and lastGood', async () => {
  const t = 1000;
  let seenSignal = null;
  const integ = createIntegration({
    name: 'tapo',
    now: () => t,
    collect: async ({signal}) => {
      seenSignal = signal;
      return {watts: 42};
    },
  });

  assert.equal(integ.lastGood(), null);
  assert.deepEqual(integ.health(), {
    name: 'tapo',
    state: 'unavailable',
    source: 'none',
    asOf: null,
    failures: 0,
    reason: null,
    nextAttemptAt: null,
    circuit: 'closed',
  });

  const res = await integ.run();
  assert.ok(seenSignal instanceof AbortSignal);
  assert.deepEqual(res.value, {watts: 42});
  assert.deepEqual(res.health, {
    name: 'tapo',
    state: 'healthy',
    source: 'live',
    asOf: 1000,
    failures: 0,
    reason: null,
    nextAttemptAt: null,
    circuit: 'closed',
  });
  assert.deepEqual(integ.lastGood(), {value: {watts: 42}, at: 1000});
  assert.deepEqual(integ.health(), res.health);
});

test('timeout races against hung collector and degrades to lastGood with reason timeout', async () => {
  let t = 5000;
  let step = 0;
  let hungSignal = null;
  const integ = createIntegration({
    name: 'slow-api',
    timeoutMs: 20,
    baseBackoffMs: 1000,
    now: () => t,
    random: () => 1,
    collect: ({signal}) => {
      step += 1;
      if (step === 1) return Promise.resolve({ok: 1});
      hungSignal = signal;
      return new Promise(() => {});
    },
  });

  await integ.run();
  t = 6000;
  const start = Date.now();
  const res = await integ.run();
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 500, `expected quick timeout, got ${elapsed}ms`);
  assert.equal(hungSignal?.aborted, true);
  assert.deepEqual(res.value, {ok: 1});
  assert.deepEqual(res.health, {
    name: 'slow-api',
    state: 'degraded',
    source: 'cache',
    asOf: 5000,
    failures: 1,
    reason: 'timeout',
    nextAttemptAt: 7000,
    circuit: 'closed',
  });

  // Explicit AbortError also maps to 'timeout'.
  const aborted = createIntegration({
    name: 'aborted',
    now: () => t,
    collect: async () => { throw Object.assign(new Error('cancelled'), {name: 'AbortError'}); },
  });
  const abortRes = await aborted.run();
  assert.equal(abortRes.value, null);
  assert.equal(abortRes.health.reason, 'timeout');
  assert.equal(abortRes.health.state, 'unavailable');
});

test('exponential backoff respects jitter bounds and caps at maxBackoffMs', async () => {
  const measureDelays = async randVal => {
    let t = 0;
    const integ = createIntegration({
      name: 'exp',
      baseBackoffMs: 1000,
      maxBackoffMs: 5000,
      failureThreshold: 10,
      now: () => t,
      random: () => randVal,
      collect: async () => { throw new Error('down'); },
    });
    const delays = [];
    for (let i = 0; i < 5; i++) {
      const res = await integ.run({force: true});
      delays.push(res.health.nextAttemptAt - t);
      t = res.health.nextAttemptAt;
    }
    return delays;
  };

  // random = 0 -> 0.5x: raw [1000, 2000, 4000, 5000, 5000] -> [500, 1000, 2000, 2500, 2500]
  assert.deepEqual(await measureDelays(0), [500, 1000, 2000, 2500, 2500]);
  // random ~ 1 -> 1.0x: raw [1000, 2000, 4000, 5000, 5000] -> [1000, 2000, 4000, 5000, 5000]
  assert.deepEqual(await measureDelays(0.999999), [1000, 2000, 4000, 5000, 5000]);
});

test('backoff skips collect until nextAttemptAt and closed circuit honours force', async () => {
  let t = 10000;
  let calls = 0;
  let shouldFail = false;
  const integ = createIntegration({
    name: 'backoff',
    baseBackoffMs: 30000,
    failureThreshold: 3,
    now: () => t,
    random: () => 1,
    collect: async () => {
      calls += 1;
      if (shouldFail) throw new Error('blip');
      return {v: calls};
    },
  });

  await integ.run();
  shouldFail = true;
  t = 11000;
  const f1 = await integ.run();
  assert.equal(calls, 2);
  assert.equal(f1.health.nextAttemptAt, 41000);
  assert.equal(f1.health.circuit, 'closed');

  // Within backoff: unforced run skips collect and returns cached value.
  t = 20000;
  const skipped = await integ.run();
  assert.equal(calls, 2);
  assert.deepEqual(skipped.value, {v: 1});
  assert.equal(skipped.health.source, 'cache');

  // Closed circuit: force bypasses backoff.
  shouldFail = false;
  const forced = await integ.run({force: true});
  assert.equal(calls, 3);
  assert.deepEqual(forced.value, {v: 3});
  assert.equal(forced.health.state, 'healthy');
  assert.equal(forced.health.source, 'live');
  assert.equal(forced.health.failures, 0);

  // Fail again and wait until exact nextAttemptAt for unforced retry.
  shouldFail = true;
  t = 30000;
  await integ.run();
  assert.equal(calls, 4);
  t = 59999;
  await integ.run();
  assert.equal(calls, 4);
  shouldFail = false;
  t = 60000;
  const retried = await integ.run();
  assert.equal(calls, 5);
  assert.equal(retried.health.state, 'healthy');
});

test('circuit opens after threshold, blocks force during first baseBackoffMs, honours after, and half-open trial closes circuit', async () => {
  let t = 0;
  let calls = 0;
  let shouldFail = true;
  const integ = createIntegration({
    name: 'breaker',
    baseBackoffMs: 30000,
    maxBackoffMs: 1800000,
    failureThreshold: 3,
    now: () => t,
    random: () => 1,
    collect: async () => {
      calls += 1;
      if (shouldFail) throw new Error('err');
      return {ok: true};
    },
  });

  // 3 failures -> circuit opens at t = 90000 with nextAttemptAt = 90000 + 120000 = 210000
  await integ.run(); // t=0, f=1, next=30000
  t = 30000;
  await integ.run(); // t=30000, f=2, next=90000
  t = 90000;
  const opened = await integ.run(); // t=90000, f=3, openedAt=90000, next=210000
  assert.equal(calls, 3);
  assert.equal(opened.health.circuit, 'open');
  assert.equal(opened.health.nextAttemptAt, 210000);

  // Within first baseBackoffMs (90000..119999): force is ignored.
  t = 119999;
  const blocked = await integ.run({force: true});
  assert.equal(calls, 3);
  assert.equal(blocked.health.circuit, 'open');

  // After first baseBackoffMs (t >= 120000) while still < nextAttemptAt: unforced skips, forced runs.
  t = 120000;
  await integ.run();
  assert.equal(calls, 3);
  const forcedFail = await integ.run({force: true});
  assert.equal(calls, 4);
  assert.equal(forcedFail.health.failures, 4);
  assert.equal(forcedFail.health.circuit, 'open');
  assert.equal(forcedFail.health.nextAttemptAt, 120000 + 240000);

  // Advance to nextAttemptAt -> health reports half-open; unforced trial succeeds and closes circuit.
  t = 360000;
  assert.equal(integ.health().circuit, 'half-open');
  shouldFail = false;
  const recovered = await integ.run();
  assert.equal(calls, 5);
  assert.deepEqual(recovered.value, {ok: true});
  assert.deepEqual(recovered.health, {
    name: 'breaker',
    state: 'healthy',
    source: 'live',
    asOf: 360000,
    failures: 0,
    reason: null,
    nextAttemptAt: null,
    circuit: 'closed',
  });
});

test('stale vs degraded transitions around staleAfterMs and defaults to Infinity', async () => {
  let t = 1000;
  let fail = false;
  const integ = createIntegration({
    name: 'metrics',
    staleAfterMs: 60000,
    baseBackoffMs: 100000,
    now: () => t,
    random: () => 1,
    collect: async () => {
      if (fail) throw new Error('offline');
      return {temp: 40};
    },
  });

  await integ.run();
  fail = true;
  t = 31000; // age 30000 <= 60000
  const deg = await integ.run();
  assert.equal(deg.health.state, 'degraded');
  assert.equal(deg.health.source, 'cache');

  t = 61000; // age 60000 (not older than 60000)
  assert.equal(integ.health().state, 'degraded');

  t = 61001; // age 60001 > 60000
  assert.equal(integ.health().state, 'stale');
  const staleRun = await integ.run();
  assert.equal(staleRun.health.state, 'stale');
  assert.deepEqual(staleRun.value, {temp: 40});

  // Default staleAfterMs = Infinity stays degraded indefinitely.
  let t2 = 1000;
  let fail2 = false;
  const inf = createIntegration({
    name: 'inf',
    now: () => t2,
    collect: async () => {
      if (fail2) throw new Error('err');
      return {ok: 1};
    },
  });
  await inf.run();
  fail2 = true;
  t2 = 1000 + 365 * 86400e3;
  const res = await inf.run();
  assert.equal(res.health.state, 'degraded');
});

test('schema validation failures count as reason schema and preserve lastGood', async () => {
  let t = 1000;
  let payload = {count: 5};
  const integ = createIntegration({
    name: 'validated',
    now: () => t,
    random: () => 1,
    validate: v => Boolean(v && typeof v.count === 'number'),
    collect: async () => payload,
  });

  await integ.run();
  payload = {bad: true};
  t = 2000;
  const bad = await integ.run();
  assert.deepEqual(bad.value, {count: 5});
  assert.equal(bad.health.state, 'degraded');
  assert.equal(bad.health.source, 'cache');
  assert.equal(bad.health.reason, 'schema');
  assert.equal(bad.health.failures, 1);
  assert.deepEqual(integ.lastGood(), {value: {count: 5}, at: 1000});

  // Validator throwing also resolves with reason 'schema'.
  const throwingVal = createIntegration({
    name: 'val-throw',
    now: () => t,
    validate: () => { throw new Error('boom'); },
    collect: async () => ({x: 1}),
  });
  const tv = await throwingVal.run();
  assert.equal(tv.value, null);
  assert.equal(tv.health.reason, 'schema');
});

test('synchronous throws, async rejections, message truncation, and HTTP status reasons never reject', async () => {
  const t = 1000;
  const syncThrow = createIntegration({
    name: 'sync',
    now: () => t,
    collect: () => { throw new Error('sync crash'); },
  });
  const sRes = await syncThrow.run();
  assert.equal(sRes.value, null);
  assert.equal(sRes.health.reason, 'sync crash');
  assert.equal(sRes.health.state, 'unavailable');

  const longMsg = 'x'.repeat(200);
  const asyncReject = createIntegration({
    name: 'async',
    now: () => t,
    collect: async () => { throw new Error(longMsg); },
  });
  const aRes = await asyncReject.run();
  assert.equal(aRes.value, null);
  assert.equal(aRes.health.reason.length, 120);
  assert.equal(aRes.health.reason, 'x'.repeat(120));

  const http429 = createIntegration({
    name: 'rate-limited',
    now: () => t,
    collect: async () => { throw Object.assign(new Error('Too Many Requests'), {status: 429}); },
  });
  const hRes = await http429.run();
  assert.equal(hRes.value, null);
  assert.equal(hRes.health.reason, 'http 429');
});

test('softFailure returns collector fallback value, does not overwrite lastGood, and schedules backoff', async () => {
  let t = 1000;
  let calls = 0;
  let nextVal = {available: false, note: 'token expired'};
  const integ = createIntegration({
    name: 'ai',
    baseBackoffMs: 10000,
    now: () => t,
    random: () => 1,
    softFailure: v => (v.available ? null : v.note),
    collect: async () => {
      calls += 1;
      return nextVal;
    },
  });

  // Soft failure with no prior lastGood -> source 'none', state 'unavailable', returns fallback value.
  const first = await integ.run();
  assert.equal(calls, 1);
  assert.deepEqual(first.value, {available: false, note: 'token expired'});
  assert.equal(first.health.state, 'unavailable');
  assert.equal(first.health.source, 'none');
  assert.equal(first.health.reason, 'token expired');
  assert.equal(first.health.failures, 1);
  assert.equal(first.health.nextAttemptAt, 11000);
  assert.equal(integ.lastGood(), null);

  // During backoff, collect is skipped and value is null (no lastGood).
  t = 5000;
  const skippedNoGood = await integ.run();
  assert.equal(calls, 1);
  assert.equal(skippedNoGood.value, null);
  assert.equal(skippedNoGood.health.source, 'none');

  // Recover with a live value -> stored as lastGood.
  t = 11000;
  nextVal = {available: true, used: 40};
  const live = await integ.run();
  assert.equal(calls, 2);
  assert.deepEqual(live.value, {available: true, used: 40});
  assert.equal(live.health.state, 'healthy');
  assert.equal(live.health.source, 'live');
  assert.deepEqual(integ.lastGood(), {value: {available: true, used: 40}, at: 11000});

  // Soft failure with prior lastGood -> returns fallback value from this run, source 'cache', lastGood unchanged.
  t = 12000;
  nextVal = {available: false, note: 'rate limited', fallbackUsed: 35};
  const softWithGood = await integ.run();
  assert.equal(calls, 3);
  assert.deepEqual(softWithGood.value, {available: false, note: 'rate limited', fallbackUsed: 35});
  assert.equal(softWithGood.health.state, 'degraded');
  assert.equal(softWithGood.health.source, 'cache');
  assert.equal(softWithGood.health.asOf, 11000);
  assert.equal(softWithGood.health.reason, 'rate limited');
  assert.equal(softWithGood.health.failures, 1);
  assert.deepEqual(integ.lastGood(), {value: {available: true, used: 40}, at: 11000});

  // Backoff-skipped run returns lastGood (not soft-failed value).
  t = 15000;
  const skippedWithGood = await integ.run();
  assert.equal(calls, 3);
  assert.deepEqual(skippedWithGood.value, {available: true, used: 40});
  assert.equal(skippedWithGood.health.source, 'cache');
});

test('concurrent run calls share a single in-flight collect', async () => {
  let t = 1000;
  let calls = 0;
  let release = () => {};
  const integ = createIntegration({
    name: 'concurrent',
    now: () => t,
    collect: () => {
      calls += 1;
      const n = calls;
      return new Promise(resolve => {
        release = () => resolve({call: n});
      });
    },
  });

  const p1 = integ.run();
  const p2 = integ.run();
  const p3 = integ.run({force: true});
  assert.equal(calls, 1);
  release();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(r1.value, {call: 1});
  assert.deepEqual(r2, r1);
  assert.deepEqual(r3, r1);

  // Subsequent call after settlement starts a new collect.
  t = 2000;
  const p4 = integ.run();
  assert.equal(calls, 2);
  release();
  const r4 = await p4;
  assert.deepEqual(r4.value, {call: 2});
});

test('two integrations maintain completely isolated state', async () => {
  let t = 1000;
  const a = createIntegration({
    name: 'alpha',
    failureThreshold: 2,
    baseBackoffMs: 5000,
    now: () => t,
    random: () => 1,
    collect: async () => { throw new Error('alpha down'); },
  });
  const b = createIntegration({
    name: 'beta',
    failureThreshold: 2,
    baseBackoffMs: 5000,
    now: () => t,
    random: () => 1,
    collect: async () => ({ok: 'beta'}),
  });

  await a.run();
  t = 6000;
  await a.run();
  assert.equal(a.health().circuit, 'open');
  assert.equal(a.health().failures, 2);

  const bRes = await b.run();
  assert.deepEqual(bRes.value, {ok: 'beta'});
  assert.equal(bRes.health.state, 'healthy');
  assert.equal(bRes.health.circuit, 'closed');
  assert.equal(bRes.health.failures, 0);
  assert.equal(a.health().name, 'alpha');
  assert.equal(b.health().name, 'beta');
});

test('a failed half-open trial restarts the force-blocked window', async () => {
  let t = 1000;
  let calls = 0;
  const integ = createIntegration({
    name: 'half-open',
    baseBackoffMs: 1000,
    failureThreshold: 2,
    now: () => t,
    random: () => 1,
    collect: async () => {
      calls++;
      throw new Error('still down');
    },
  });

  await integ.run();
  t = (await integ.run({force: true})).health.nextAttemptAt;
  assert.equal(integ.health().circuit, 'half-open');
  const trial = await integ.run();
  assert.equal(trial.health.circuit, 'open');
  assert.equal(trial.health.failures, 3);

  t += 999;
  const blocked = await integ.run({force: true});
  assert.equal(calls, 3);
  assert.deepEqual(blocked, trial);

  t++;
  await integ.run({force: true});
  assert.equal(calls, 4);
});

test('a hung collector still times out when nothing else keeps the process alive', async () => {
  const {execFile} = await import('node:child_process');
  const {fileURLToPath} = await import('node:url');
  const moduleUrl = new URL('../server/integration.mjs', import.meta.url).href;
  const script = `import {createIntegration} from ${JSON.stringify(moduleUrl)};
const integ = createIntegration({name: 'x', timeoutMs: 20, collect: () => new Promise(() => {})});
integ.run().then(r => console.log('resolved:' + r.health.reason));`;
  const out = await new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', script],
    {cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 10000}, (err, stdout) => err ? reject(err) : resolve(stdout)));
  assert.equal(out.trim(), 'resolved:timeout');
});
