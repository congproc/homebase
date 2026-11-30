import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  appendSample,
  computeBurnRate,
  createAiLimits,
  parseAntigravityQuota,
  parseAntigravityResetCredits,
  parseClaudeResetCredits,
  parseClaudeUsage,
  parseCodexRateLimits,
  parseCodexResetCredits,
  parseCodexUsage,
  readAntigravityLimits,
  readClaudeLimits,
  readCodexLimits,
} from '../server/ai-limits.mjs';

const NOW = Date.parse('2026-11-30T14:00:00Z');

test('parseClaudeUsage normalizes five_hour, seven_day, model windows, extra usage, and expired resets', () => {
  const res = parseClaudeUsage({
    five_hour: {utilization: 84, resets_at: '2026-11-30T18:10:00+00:00'},
    seven_day: {utilization: 29.4, resets_at: '2026-12-02T20:00:00+00:00'},
    seven_day_sonnet: {utilization: 45, resets_at: '2026-11-30T12:00:00+00:00'}, // already reset
    seven_day_opus: null,
    extra_usage: {is_enabled: true, utilization: 12, spend_limit_reached: false},
  }, {now: NOW, plan: 'Pro', source: 'api', asOf: NOW});

  assert.equal(res.available, true);
  assert.equal(res.plan, 'Pro');
  assert.equal(res.level, 'warn');
  assert.equal(res.extra, 'Extra usage 12%');
  assert.equal(res.windows.length, 3);
  assert.deepEqual(res.windows.map(w => [w.id, w.usedPercent, w.level, !!w.reset]), [
    ['5h', 84, 'warn', false],
    ['7d', 29.4, 'ok', false],
    ['7d-sonnet', 0, 'ok', true],
  ]);
});

test('parseClaudeUsage falls back to limits array when top-level fields are absent', () => {
  const res = parseClaudeUsage({
    limits: [
      {kind: 'session', group: 'session', percent: 96, resets_at: '2026-11-30T17:00:00Z'},
      {kind: 'weekly_all', group: 'weekly', percent: 20, resets_at: '2026-12-05T00:00:00Z'},
    ],
  }, {now: NOW});
  assert.equal(res.level, 'critical');
  assert.deepEqual(res.windows.map(w => [w.id, w.usedPercent]), [['5h', 96], ['7d', 20]]);
});

test('readClaudeLimits calls API when token is valid, and falls back to ~/.claude.json when expired or disabled', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ai-claude-'));
  await mkdir(join(home, '.claude'), {recursive: true});
  await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: {accessToken: 'tok-live', expiresAt: NOW + 3600e3, subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x'},
  }));
  await writeFile(join(home, '.claude.json'), JSON.stringify({
    cachedUsageUtilization: {
      fetchedAtMs: NOW - 600e3,
      utilization: {five_hour: {utilization: 12, resets_at: '2026-11-30T18:00:00Z'}},
    },
  }));

  let calls = 0;
  const mockFetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        five_hour: {utilization: 42, resets_at: '2026-11-30T18:00:00Z'},
        seven_day: {utilization: 15, resets_at: '2026-12-04T00:00:00Z'},
      }),
    };
  };

  const live = await readClaudeLimits({home, fetchImpl: mockFetch, now: NOW});
  assert.equal(calls, 1);
  assert.equal(live.source, 'api');
  assert.equal(live.plan, 'Max 5×');
  assert.equal(live.stale, false);
  assert.equal(live.windows[0].usedPercent, 42);

  // Disabled API -> reads cache without calling fetch.
  const disabled = await readClaudeLimits({home, apiEnabled: false, fetchImpl: mockFetch, now: NOW});
  assert.equal(calls, 1);
  assert.equal(disabled.source, 'cache');
  assert.equal(disabled.stale, true);
  assert.equal(disabled.windows[0].usedPercent, 12);

  // Expired token -> does not call fetch, falls back to newer lastGood.
  await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: {accessToken: 'tok-expired', expiresAt: NOW - 1000, subscriptionType: 'pro'},
  }));
  const expired = await readClaudeLimits({home, fetchImpl: mockFetch, now: NOW, lastGood: live});
  assert.equal(calls, 1);
  assert.equal(expired.source, 'cache');
  assert.equal(expired.windows[0].usedPercent, 42);
  assert.match(expired.note, /expired/i);
});

test('parseCodexRateLimits supports resets_at (Unix sec), legacy resets_in_seconds, and auto-reset', () => {
  const modern = parseCodexRateLimits({
    timestamp: '2026-11-30T13:25:00Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        plan_type: 'plus',
        primary: {used_percent: 25, window_minutes: 300, resets_at: Math.floor((NOW + 7200e3) / 1000)},
        secondary: {used_percent: 82, window_minutes: 10080, resets_at: Math.floor((NOW + 86400e3) / 1000)},
        credits: {has_credits: true, unlimited: false, balance: '14.50'},
      },
    },
  }, {now: NOW});
  assert.equal(modern.plan, 'Plus');
  assert.equal(modern.level, 'warn');
  assert.equal(modern.extra, 'Credits: 14.50');
  assert.equal(modern.windows[0].usedPercent, 25);
  assert.equal(modern.windows[1].usedPercent, 82);

  const legacy = parseCodexRateLimits({
    timestamp: '2026-11-30T10:00:00Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: {used_percent: 90, window_minutes: 300, resets_in_seconds: 3600}, // reset at 11:00 < NOW
        secondary: {used_percent: 40, window_minutes: 10080, resets_in_seconds: 86400},
      },
    },
  }, {now: NOW});
  assert.equal(legacy.windows[0].usedPercent, 0);
  assert.equal(legacy.windows[0].reset, true);
  assert.equal(legacy.windows[1].usedPercent, 40);
});

test('readCodexLimits skips malformed lines and picks the newest rollout event', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ai-codex-'));
  const oldDir = join(home, '.codex', 'sessions', '2026', '11', '29');
  const newDir = join(home, '.codex', 'sessions', '2026', '11', '30');
  await mkdir(oldDir, {recursive: true});
  await mkdir(newDir, {recursive: true});
  await writeFile(join(oldDir, 'rollout-2026-11-29T10-00-00.jsonl'), JSON.stringify({
    timestamp: '2026-11-29T10:00:00Z',
    type: 'event_msg',
    payload: {type: 'token_count', rate_limits: {primary: {used_percent: 99, window_minutes: 300, resets_at: Math.floor((NOW + 3600e3) / 1000)}}},
  }) + '\n');
  await writeFile(join(newDir, 'rollout-2026-11-30T13-30-00.jsonl'), [
    '{"not valid json',
    JSON.stringify({
      timestamp: '2026-11-30T13:30:00Z',
      type: 'event_msg',
      payload: {type: 'token_count', rate_limits: {plan_type: 'pro', primary: {used_percent: 11, window_minutes: 300, resets_at: Math.floor((NOW + 7200e3) / 1000)}}},
    }),
    JSON.stringify({timestamp: '2026-11-30T13:31:00Z', type: 'event_msg', payload: {type: 'other'}}),
  ].join('\n') + '\n');

  const res = await readCodexLimits({home, apiEnabled: false, now: NOW});
  assert.equal(res.available, true);
  assert.equal(res.source, 'local-log');
  assert.equal(res.plan, 'Pro');
  assert.equal(res.windows[0].usedPercent, 11);
});

test('parseCodexUsage and parseCodexResetCredits parse online WHAM usage and banked reset expiry', () => {
  const creditsRaw = {
    available_count: 2,
    credits: [
      {id: 'c-late', status: 'available', title: 'Full reset (Weekly + 5 hr)', granted_at: '2026-11-26T05:00:00Z', expires_at: '2026-12-26T05:00:00Z'},
      {id: 'c-expired', status: 'available', title: 'Expired reset', expires_at: '2026-11-29T00:00:00Z'},
      {id: 'c-used', status: 'redeemed', title: 'Used reset', expires_at: '2026-12-20T00:00:00Z'},
      {id: 'c-soon', status: 'available', title: 'Full reset (Weekly + 5 hr)', granted_at: '2026-11-01T21:57:30Z', expires_at: '2026-12-01T21:57:30Z'},
    ],
  };
  const rc = parseCodexResetCredits(creditsRaw, {now: NOW});
  assert.equal(rc.availableCount, 2);
  assert.deepEqual(rc.items.map(c => c.id), ['c-soon', 'c-late']);

  const res = parseCodexUsage({
    plan_type: 'plus',
    rate_limit: {
      primary_window: {used_percent: 12, limit_window_seconds: 18000, reset_at: Math.floor((NOW + 7200e3) / 1000)},
      secondary_window: {used_percent: 31, limit_window_seconds: 604800, reset_at: Math.floor((NOW + 86400e3) / 1000)},
    },
    rate_limit_reset_credits: {available_count: 2},
  }, {now: NOW, resetCreditsRaw: creditsRaw});
  assert.equal(res.source, 'api');
  assert.equal(res.plan, 'Plus');
  assert.deepEqual(res.windows.map(w => [w.id, w.usedPercent]), [['5h', 12], ['7d', 31]]);
  assert.equal(res.resetCredits.availableCount, 2);
  assert.equal(res.resetCredits.items.length, 2);
  assert.equal(res.resetCredits.items[0].id, 'c-soon');
});

test('readCodexLimits queries WHAM API online and falls back to local logs on auth error', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ai-codex-api-'));
  await mkdir(join(home, '.codex', 'sessions', '2026', '11', '30'), {recursive: true});
  await writeFile(join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {access_token: 'SECRET_CODEX_TOK', account_id: 'acct-123'},
  }));
  await writeFile(join(home, '.codex', 'sessions', '2026', '11', '30', 'rollout-2026-11-30T13-00-00.jsonl'), JSON.stringify({
    timestamp: '2026-11-30T13:00:00Z',
    type: 'event_msg',
    payload: {type: 'token_count', rate_limits: {plan_type: 'plus', primary: {used_percent: 5, window_minutes: 300, resets_at: Math.floor((NOW + 3600e3) / 1000)}}},
  }) + '\n');

  const seenUrls = [];
  const mockFetch = async (url, opts) => {
    seenUrls.push([url, opts.headers['ChatGPT-Account-Id']]);
    if (url.includes('rate-limit-reset-credits')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          available_count: 1,
          credits: [{id: 'rc-1', status: 'available', title: 'Full reset (Weekly + 5 hr)', expires_at: '2026-12-01T21:57:30Z'}],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        plan_type: 'plus',
        rate_limit: {
          primary_window: {used_percent: 44, limit_window_seconds: 18000, reset_at: Math.floor((NOW + 7200e3) / 1000)},
          secondary_window: {used_percent: 31, limit_window_seconds: 604800, reset_at: Math.floor((NOW + 86400e3) / 1000)},
        },
        rate_limit_reset_credits: {available_count: 1},
      }),
    };
  };

  const live = await readCodexLimits({home, fetchImpl: mockFetch, now: NOW});
  assert.equal(live.source, 'api');
  assert.equal(live.windows[0].usedPercent, 44);
  assert.equal(live.resetCredits.availableCount, 1);
  assert.equal(live.resetCredits.items[0].id, 'rc-1');
  assert.equal(seenUrls.length, 2);
  assert.equal(seenUrls[0][1], 'acct-123');

  // 401 falls back cleanly to local session log.
  const fallback = await readCodexLimits({home, fetchImpl: async () => ({ok: false, status: 401}), now: NOW});
  assert.equal(fallback.source, 'local-log');
  assert.equal(fallback.windows[0].usedPercent, 5);
  assert.match(fallback.note, /expired/i);
});

test('parseClaudeResetCredits extracts cedar_ember grants and ignores paused/expired grants', () => {
  const rc = parseClaudeResetCredits({
    cedar_ember: {
      eligible: true,
      grants: [
        {id: 'expired', label: 'Old reset', resets_left: 1, ends_at: '2026-11-29T00:00:00Z', paused: false},
        {id: 'paused', label: 'Paused reset', resets_left: 1, ends_at: '2026-12-10T00:00:00Z', paused: true},
        {id: 'full-reset-2611', label: 'One full limit reset (November 2026)', resets_left: 1, starts_at: '2026-11-10T21:30:00Z', ends_at: '2026-12-10T22:00:00Z', paused: false},
      ],
    },
  }, {now: NOW});
  assert.equal(rc.availableCount, 1);
  assert.equal(rc.items.length, 1);
  assert.equal(rc.items[0].id, 'full-reset-2611');
  assert.equal(rc.items[0].title, 'One full limit reset (November 2026)');
});

test('parseAntigravityQuota converts remainingFraction, groups buckets, extracts tier & banked resets, and sorts 5h before weekly', () => {
  const res = parseAntigravityQuota({
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 3.8 Flash',
        buckets: [
          {bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-12-07T13:32:02Z', remainingFraction: 0.993},
          {bucketId: 'gemini-5h', window: '5h', resetTime: '2026-11-30T18:32:02Z', remainingFraction: 0.9865},
        ],
      },
      {
        displayName: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5, GPT-OSS 120B',
        buckets: [
          {bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-12-07T13:12:13Z', remainingFraction: 0.5},
          {bucketId: '3p-5h', window: '5h', resetTime: '2026-11-30T18:12:13Z', remainingFraction: 0},
        ],
      },
    ],
    bankedResets: [
      {resetId: 'br-1', displayLabel: 'Banked quota reset', remainingCount: 2, expireTime: '2026-12-15T00:00:00Z'},
      {resetId: 'br-old', displayLabel: 'Expired', remainingCount: 1, expireTime: '2026-11-20T00:00:00Z'},
    ],
  }, {now: NOW, plan: 'Consumer', tierInfo: {paidTier: {name: 'Google AI Pro'}}});

  assert.equal(res.available, true);
  assert.equal(res.plan, 'Google AI Pro');
  assert.equal(res.level, 'critical');
  assert.deepEqual(res.windows.map(w => [w.id, w.group, w.usedPercent, w.level]), [
    ['gemini-5h', 'Gemini Models', 1.3, 'ok'],
    ['gemini-weekly', 'Gemini Models', 0.7, 'ok'],
    ['3p-5h', 'Claude and GPT models', 100, 'critical'],
    ['3p-weekly', 'Claude and GPT models', 50, 'ok'],
  ]);
  assert.equal(res.windows[0].groupNote, 'Gemini 4 Neon, Gemini 3.8 Flash');
  assert.equal(res.resetCredits.availableCount, 2);
  assert.equal(res.resetCredits.items[0].id, 'br-1');
  assert.equal(parseAntigravityResetCredits({banked_resets: [{reset_id: 's1', display_label: 'Snake', remaining_count: 1, expire_time: '2026-12-10T00:00:00Z'}]}, {now: NOW}).availableCount, 1);
});

test('readAntigravityLimits falls back to lastGood when token is expired', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ai-agy-'));
  await mkdir(join(home, '.gemini', 'antigravity-cli'), {recursive: true});
  await writeFile(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({
    auth_method: 'consumer',
    token: {access_token: 'expired-tok', expiry: '2026-11-30T13:00:00Z'},
  }));
  let fetched = false;
  const lastGood = {
    agent: 'antigravity',
    plan: 'Consumer',
    asOf: NOW - 1800e3,
    windows: [{id: '3p-5h', label: '5-hour', group: 'Claude and GPT models', windowMinutes: 300, usedPercent: 65, resetsAt: NOW + 3600e3}],
  };
  const res = await readAntigravityLimits({home, fetchImpl: async () => { fetched = true; }, now: NOW, lastGood});
  assert.equal(fetched, false);
  assert.equal(res.source, 'cache');
  assert.equal(res.stale, true);
  assert.equal(res.windows[0].usedPercent, 65);
  assert.match(res.note, /expired/i);
});

test('computeBurnRate estimates time to 100% within the same reset cycle', () => {
  const resetsAt = NOW + 2 * 3600e3;
  let pts = [];
  pts = appendSample(pts, {at: NOW - 3600e3, usedPercent: 20, resetsAt}, NOW);
  pts = appendSample(pts, {at: NOW - 1800e3, usedPercent: 40, resetsAt}, NOW);
  pts = appendSample(pts, {at: NOW, usedPercent: 60, resetsAt}, NOW);

  const fc = computeBurnRate(pts, {usedPercent: 60, resetsAt}, NOW);
  assert.ok(fc);
  assert.equal(fc.perHour, 40);
  assert.equal(fc.hitAt, NOW + 3600e3);
  assert.equal(fc.willHitBeforeReset, true);

  // Different reset cycle is ignored.
  assert.equal(computeBurnRate(pts, {usedPercent: 60, resetsAt: resetsAt + 10 * 3600e3}, NOW), null);
});

test('createAiLimits caches results, persists state without secrets, and reports summary status', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hb-ai-ctrl-'));
  const stateFile = join(home, 'state', 'ai-limits.json');
  await mkdir(join(home, '.claude'), {recursive: true});
  await writeFile(join(home, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: {accessToken: 'SECRET_CLAUDE_TOKEN_123', expiresAt: NOW + 3600e3, subscriptionType: 'pro'},
  }));
  let calls = 0;
  let clockNow = NOW;
  const tracker = createAiLimits({
    home,
    stateFile,
    installedAgents: async () => ['claude'],
    now: () => clockNow,
    fetchImpl: async () => {
      calls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({five_hour: {utilization: 88, resets_at: '2026-11-30T18:00:00Z'}}),
      };
    },
  });

  const first = await tracker.get();
  assert.equal(calls, 1);
  assert.equal(first.agents.length, 1);
  assert.equal(first.agents[0].level, 'warn');

  // Cached within TTL.
  await tracker.get();
  assert.equal(calls, 1);

  // Status summary reflects warn level.
  const summary = tracker.status();
  assert.equal(summary.length, 1);
  assert.equal(summary[0].agent, 'claude');
  assert.equal(summary[0].level, 'warn');
  assert.equal(summary[0].maxPercent, 88);

  // Persisted file never contains access tokens.
  const savedText = await readFile(stateFile, 'utf8');
  assert.equal(savedText.includes('SECRET_CLAUDE_TOKEN_123'), false);

  // Advance past force cooldown and force refresh.
  clockNow += 20000;
  await tracker.get({refresh: true});
  assert.equal(calls, 2);
});
