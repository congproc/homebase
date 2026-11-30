// Subscription usage and rate-limit tracking for coding agents: Claude Code, Codex, and Google Antigravity.
//  - Codex: local-only, parsed from the newest rollout-*.jsonl under ~/.codex/sessions.
//  - Claude Code: Anthropic's OAuth usage endpoint using ~/.claude/.credentials.json (read-only, never refreshed),
//    falling back to ~/.claude.json's cachedUsageUtilization and Homebase's last good reading.
//  - Antigravity: Google's retrieveUserQuotaSummary endpoint using ~/.gemini/antigravity-cli/antigravity-oauth-token
//    (read-only, never refreshed), falling back to Homebase's last good reading.
// State & 7-day sample history live in ~/.local/state/homebase/ai-limits.json (no tokens or emails are stored).
import {mkdir, open, readdir, readFile, rename, stat, writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const TRACKED_AGENTS = ['claude', 'codex', 'antigravity'];
export const DEFAULT_WARN_AT = [80, 95];

const DAY = 86400000;
const HOUR = 3600000;
const KEEP_MS = 7 * DAY;
const MAX_POINTS = 500;
const SAMPLE_GAP_MS = 10 * 60000;
const CACHE_MS = 3 * 60000;
const FORCE_COOLDOWN_MS = 10000;
const BACKOFF_MS = 10 * 60000;
const API_TIMEOUT_MS = 10000;
const TAIL_BYTES = 256 * 1024;
const TOKEN_MARGIN_MS = 30000;

const round1 = v => Math.round(v * 10) / 10;
const clampPct = v => round1(Math.min(100, Math.max(0, Number(v) || 0)));

function parseTimestamp(v) {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

const titleWord = s => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : null);

export function levelOfWindow(usedPercent, warnAt = DEFAULT_WARN_AT) {
  if (usedPercent == null || !Number.isFinite(usedPercent)) return 'ok';
  const [warn, crit] = warnAt;
  return usedPercent >= crit ? 'critical' : usedPercent >= warn ? 'warn' : 'ok';
}

const worstLevel = windows => {
  let out = 'ok';
  for (const w of windows) {
    if (w.level === 'critical') return 'critical';
    if (w.level === 'warn') out = 'warn';
  }
  return out;
};

/** Zeroes out windows whose reset timestamp is already in the past so stale readings don't show old usage. */
export function applyWindowResets(windows, now = Date.now(), warnAt = DEFAULT_WARN_AT) {
  return windows.map(w => {
    const expired = w.resetsAt != null && w.resetsAt <= now;
    const usedPercent = expired ? 0 : clampPct(w.usedPercent);
    return {
      ...w,
      usedPercent,
      reset: expired || undefined,
      level: levelOfWindow(usedPercent, warnAt),
    };
  });
}

function formatClaudePlan(subType, tier) {
  const base = titleWord(subType);
  const mult = typeof tier === 'string' ? tier.match(/(\d+)x\b/i)?.[1] : null;
  if (base && mult) return `${base} ${mult}×`;
  return base || null;
}

/** Normalizes Anthropic's /api/oauth/usage (or ~/.claude.json cachedUsageUtilization.utilization) payload. */
export function parseClaudeUsage(raw, {now = Date.now(), plan = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const u = raw && typeof raw === 'object' ? raw : null;
  const windows = [];
  if (u) {
    const known = [
      ['five_hour', '5h', '5-hour', 300],
      ['seven_day', '7d', 'Weekly', 10080],
      ['seven_day_sonnet', '7d-sonnet', 'Weekly · Sonnet', 10080],
      ['seven_day_opus', '7d-opus', 'Weekly · Opus', 10080],
      ['seven_day_oauth_apps', '7d-apps', 'Weekly · Apps', 10080],
      ['seven_day_cowork', '7d-cowork', 'Weekly · Cowork', 10080],
    ];
    for (const [key, id, label, windowMinutes] of known) {
      const entry = u[key];
      if (entry && typeof entry === 'object' && typeof entry.utilization === 'number') {
        windows.push({
          id,
          label,
          windowMinutes,
          usedPercent: clampPct(entry.utilization),
          resetsAt: parseTimestamp(entry.resets_at),
        });
      }
    }
    // Fallback to the newer `limits` array if top-level five_hour / seven_day fields were absent.
    if (!windows.length && Array.isArray(u.limits)) {
      const map = {session: ['5h', '5-hour', 300], weekly_all: ['7d', 'Weekly', 10080]};
      for (const item of u.limits) {
        if (!item || typeof item.percent !== 'number') continue;
        const [id, label, windowMinutes] = map[item.kind] || [String(item.kind || 'limit'), titleWord(String(item.kind || 'Limit')), item.group === 'weekly' ? 10080 : 300];
        windows.push({id, label, windowMinutes, usedPercent: clampPct(item.percent), resetsAt: parseTimestamp(item.resets_at)});
      }
    }
  }
  const normalized = applyWindowResets(windows, now, warnAt);
  let extra = null;
  const ex = u?.extra_usage;
  if (ex?.is_enabled) {
    if (ex.spend_limit_reached) extra = 'Extra usage limit reached';
    else if (typeof ex.utilization === 'number') extra = `Extra usage ${clampPct(ex.utilization)}%`;
    else extra = 'Extra usage enabled';
  }
  return {
    agent: 'claude',
    available: normalized.length > 0,
    source: normalized.length ? source : 'none',
    plan,
    asOf: normalized.length ? asOf : null,
    stale: source === 'cache',
    level: worstLevel(normalized),
    windows: normalized,
    extra,
    note,
  };
}

function codexWindowLabel(minutes, fallback) {
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-min`;
}

/** Normalizes a Codex `token_count` event_msg containing `payload.rate_limits`. */
export function parseCodexRateLimits(event, {now = Date.now(), fallbackAt = now, warnAt = DEFAULT_WARN_AT} = {}) {
  const rl = event?.payload?.rate_limits;
  if (!rl || typeof rl !== 'object') return null;
  const eventAt = parseTimestamp(event?.timestamp) ?? fallbackAt;
  const windows = [];
  const add = (slot, defaultId, defaultLabel, defaultMinutes) => {
    if (!slot || typeof slot !== 'object' || typeof slot.used_percent !== 'number') return;
    const windowMinutes = Number.isFinite(slot.window_minutes) && slot.window_minutes > 0 ? slot.window_minutes : defaultMinutes;
    const resetsAt = parseTimestamp(slot.resets_at)
      ?? (typeof slot.resets_in_seconds === 'number' && Number.isFinite(slot.resets_in_seconds) ? eventAt + Math.round(slot.resets_in_seconds * 1000) : null);
    windows.push({
      id: defaultId,
      label: codexWindowLabel(windowMinutes, defaultLabel),
      windowMinutes,
      usedPercent: clampPct(slot.used_percent),
      resetsAt,
    });
  };
  add(rl.primary, '5h', '5-hour', 300);
  add(rl.secondary, '7d', 'Weekly', 10080);
  if (!windows.length) return null;

  const normalized = applyWindowResets(windows, now, warnAt);
  let extra = null;
  if (rl.credits?.unlimited) extra = 'Unlimited credits';
  else if (rl.credits?.has_credits && Number(rl.credits.balance) > 0) extra = `Credits: ${rl.credits.balance}`;
  const hasUnresetOld = normalized.some(w => w.usedPercent > 0 && !w.reset) && now - eventAt > DAY;
  return {
    agent: 'codex',
    available: true,
    source: 'local-log',
    plan: titleWord(rl.plan_type),
    asOf: eventAt,
    stale: hasUnresetOld,
    level: worstLevel(normalized),
    windows: normalized,
    extra,
    note: null,
  };
}

/** Normalizes Google Antigravity's retrieveUserQuotaSummary response. */
export function parseAntigravityQuota(raw, {now = Date.now(), plan = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const groups = Array.isArray(raw?.groups) ? raw.groups : Array.isArray(raw?.response?.groups) ? raw.response.groups : [];
  const windows = [];
  for (const g of groups) {
    const groupName = g?.displayName || 'Models';
    const groupNote = typeof g?.description === 'string' ? g.description.replace(/^Models within this group:\s*/i, '').trim() : undefined;
    const buckets = (Array.isArray(g?.buckets) ? g.buckets : []).map(b => {
      if (!b || typeof b.remainingFraction !== 'number') return null;
      const win = String(b.window || '').toLowerCase();
      const windowMinutes = win === '5h' ? 300 : win === 'weekly' ? 10080 : 300;
      const label = win === '5h' ? '5-hour' : win === 'weekly' ? 'Weekly' : (b.displayName || b.window || 'Limit');
      const id = String(b.bucketId || `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win || 'limit'}`);
      return {
        id,
        label,
        group: groupName,
        ...(groupNote ? {groupNote} : {}),
        windowMinutes,
        usedPercent: clampPct((1 - b.remainingFraction) * 100),
        resetsAt: parseTimestamp(b.resetTime),
      };
    }).filter(Boolean).sort((a, b) => a.windowMinutes - b.windowMinutes);
    windows.push(...buckets);
  }
  const normalized = applyWindowResets(windows, now, warnAt);
  return {
    agent: 'antigravity',
    available: normalized.length > 0,
    source: normalized.length ? source : 'none',
    plan,
    asOf: normalized.length ? asOf : null,
    stale: source === 'cache',
    level: worstLevel(normalized),
    windows: normalized,
    extra: null,
    note,
  };
}

/** Reads the last `maxBytes` of a file without loading huge session transcripts into memory. */
async function readTail(filePath, maxBytes = TAIL_BYTES) {
  const fh = await open(filePath, 'r');
  try {
    const info = await fh.stat();
    const start = Math.max(0, info.size - maxBytes);
    const len = info.size - start;
    if (len <= 0) return {text: '', mtimeMs: info.mtimeMs};
    const buf = Buffer.allocUnsafe(len);
    const {bytesRead} = await fh.read(buf, 0, len, start);
    return {text: buf.subarray(0, bytesRead).toString('utf8'), mtimeMs: info.mtimeMs};
  } finally {
    await fh.close();
  }
}

async function readJsonFile(filePath) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); } catch { return null; }
}

function hydrateCached(lastGood, now, warnAt, note) {
  if (!lastGood || !Array.isArray(lastGood.windows) || !lastGood.windows.length) return null;
  const windows = applyWindowResets(lastGood.windows, now, warnAt);
  return {
    ...lastGood,
    available: true,
    source: 'cache',
    stale: true,
    level: worstLevel(windows),
    windows,
    note,
  };
}

/** Reads Codex rate limits locally from ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (newest first). */
export async function readCodexLimits({home = os.homedir(), now = Date.now(), maxFiles = 15, warnAt = DEFAULT_WARN_AT} = {}) {
  const base = path.join(home, '.codex', 'sessions');
  const years = (await readdir(base).catch(() => [])).filter(d => /^\d{4}$/.test(d)).sort().reverse();
  const candidates = [];
  outer:
  for (const y of years) {
    const months = (await readdir(path.join(base, y)).catch(() => [])).filter(d => /^\d{2}$/.test(d)).sort().reverse();
    for (const m of months) {
      const days = (await readdir(path.join(base, y, m)).catch(() => [])).filter(d => /^\d{2}$/.test(d)).sort().reverse();
      for (const d of days) {
        const dir = path.join(base, y, m, d);
        const files = (await readdir(dir).catch(() => [])).filter(f => f.endsWith('.jsonl')).sort().reverse();
        for (const f of files) {
          candidates.push(path.join(dir, f));
          if (candidates.length >= maxFiles) break outer;
        }
      }
    }
  }
  if (!candidates.length) {
    return {agent: 'codex', available: false, source: 'none', plan: null, asOf: null, stale: false, level: 'ok', windows: [], extra: null, note: 'No Codex sessions recorded yet'};
  }
  let best = null;
  for (const file of candidates) {
    let tail;
    try { tail = await readTail(file); } catch { continue; }
    const lines = tail.text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.includes('"rate_limits"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.type !== 'event_msg' || obj?.payload?.type !== 'token_count') continue;
      const parsed = parseCodexRateLimits(obj, {now, fallbackAt: tail.mtimeMs, warnAt});
      if (parsed) {
        if (!best || (parsed.asOf ?? 0) > (best.asOf ?? 0)) best = parsed;
        break;
      }
    }
    // Check a couple of newest files in case two sessions overlapped and a slightly older filename was updated later.
    if (best && candidates.indexOf(file) >= 2) break;
  }
  if (best) return best;
  return {agent: 'codex', available: false, source: 'none', plan: null, asOf: null, stale: false, level: 'ok', windows: [], extra: null, note: 'No rate-limit readings in recent Codex sessions'};
}

/** Reads Claude Code limits via Anthropic's OAuth usage endpoint, falling back to ~/.claude.json cache or lastGood. */
export async function readClaudeLimits({home = os.homedir(), apiEnabled = true, fetchImpl = fetch, now = Date.now(), lastGood = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const creds = await readJsonFile(path.join(home, '.claude', '.credentials.json'));
  const oauth = creds?.claudeAiOauth;
  const plan = formatClaudePlan(oauth?.subscriptionType, oauth?.rateLimitTier);

  const fallbackFromCache = async reason => {
    const claudeState = await readJsonFile(path.join(home, '.claude.json'));
    const cached = claudeState?.cachedUsageUtilization;
    const fromFile = cached?.utilization ? parseClaudeUsage(cached.utilization, {
      now, plan, source: 'cache', asOf: parseTimestamp(cached.fetchedAtMs) ?? now, note: reason, warnAt,
    }) : null;
    const fromLast = hydrateCached(lastGood, now, warnAt, reason);
    if (fromFile?.available && fromLast?.available) return (fromFile.asOf ?? 0) >= (fromLast.asOf ?? 0) ? fromFile : fromLast;
    if (fromFile?.available) return fromFile;
    if (fromLast?.available) return fromLast;
    return {agent: 'claude', available: false, source: 'none', plan, asOf: null, stale: false, level: 'ok', windows: [], extra: null, note: reason};
  };

  if (!oauth?.accessToken) return fallbackFromCache('Not signed in to Claude Code');
  if (!apiEnabled) return fallbackFromCache('Live API polling disabled in config');
  const expiresAt = parseTimestamp(oauth.expiresAt);
  if (expiresAt != null && expiresAt <= now + TOKEN_MARGIN_MS) {
    return fallbackFromCache('Sign-in token expired — open Claude Code once to refresh');
  }

  try {
    const r = await fetchImpl('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-code/2.1',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) {
      return fallbackFromCache('Sign-in token expired — open Claude Code once to refresh');
    }
    if (!r.ok) {
      const err = await fallbackFromCache(`Usage API returned HTTP ${r.status}`);
      return {...err, _backoff: r.status === 429 || r.status >= 500};
    }
    const data = await r.json();
    const parsed = parseClaudeUsage(data, {now, plan, source: 'api', asOf: now, warnAt});
    if (!parsed.available) return fallbackFromCache('Usage API returned no limit windows');
    return parsed;
  } catch (e) {
    const err = await fallbackFromCache(e?.name === 'TimeoutError' ? 'Usage API timed out' : 'Could not reach Anthropic usage API');
    return {...err, _backoff: true};
  }
}

/** Reads Antigravity quota via Google's daily Cloud Code endpoint, falling back to Homebase's last good reading. */
export async function readAntigravityLimits({home = os.homedir(), apiEnabled = true, fetchImpl = fetch, now = Date.now(), lastGood = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const auth = await readJsonFile(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  const token = auth?.token;
  const plan = titleWord(auth?.auth_method);

  const fallback = reason => {
    const cached = hydrateCached(lastGood, now, warnAt, reason);
    if (cached) return cached;
    return {agent: 'antigravity', available: false, source: 'none', plan, asOf: null, stale: false, level: 'ok', windows: [], extra: null, note: reason};
  };

  if (!token?.access_token) return fallback('Not signed in to Antigravity');
  if (!apiEnabled) return fallback('Live API polling disabled in config');
  const expiry = parseTimestamp(token.expiry);
  if (expiry != null && expiry <= now + TOKEN_MARGIN_MS) {
    return fallback('Sign-in token expired — open Antigravity once to refresh');
  }

  try {
    const r = await fetchImpl('https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'antigravity/cli/1.5.20',
        Accept: 'application/json',
      },
      body: JSON.stringify({project: 'aicode-consumers'}),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) {
      return fallback('Sign-in token expired — open Antigravity once to refresh');
    }
    if (!r.ok) {
      const err = fallback(`Quota API returned HTTP ${r.status}`);
      return {...err, _backoff: r.status === 429 || r.status >= 500};
    }
    const data = await r.json();
    const parsed = parseAntigravityQuota(data, {now, plan, source: 'api', asOf: now, warnAt});
    if (!parsed.available) return fallback('Quota API returned no limit buckets');
    return parsed;
  } catch (e) {
    const err = fallback(e?.name === 'TimeoutError' ? 'Quota API timed out' : 'Could not reach Antigravity quota API');
    return {...err, _backoff: true};
  }
}

/** Appends a usage sample to a window's 7-day history if enough time passed or usage moved noticeably. */
export function appendSample(points = [], sample, now = sample.at) {
  const kept = points.filter(p => now - p.at <= KEEP_MS);
  const last = kept.at(-1);
  if (last) {
    const sameReset = (last.resetsAt == null && sample.resetsAt == null)
      || (last.resetsAt != null && sample.resetsAt != null && Math.abs(last.resetsAt - sample.resetsAt) < 120000);
    const delta = Math.abs(sample.usedPercent - last.usedPercent);
    if (sameReset && sample.at - last.at < SAMPLE_GAP_MS && delta < 2) return kept.slice(-MAX_POINTS);
  }
  return [...kept, {at: sample.at, usedPercent: sample.usedPercent, resetsAt: sample.resetsAt}].slice(-MAX_POINTS);
}

/**
 * Estimates burn rate (%/hr) and when the window will reach 100%, using samples from the current reset cycle.
 * Returns null if already at 0% or 100%, or without at least 10 minutes and +2% of upward usage.
 */
export function computeBurnRate(samples, window, now = Date.now()) {
  if (!window || window.usedPercent <= 0 || window.usedPercent >= 100 || !window.resetsAt || window.resetsAt <= now) return null;
  if (!Array.isArray(samples) || samples.length < 2) return null;
  // Filter to samples belonging to the same reset window (resetsAt within ±3 min).
  const cycle = samples.filter(s => s.resetsAt != null && Math.abs(s.resetsAt - window.resetsAt) <= 180000 && s.at <= now);
  if (cycle.length < 2) return null;
  const first = cycle[0], last = cycle.at(-1);
  const spanMs = last.at - first.at;
  const delta = last.usedPercent - first.usedPercent;
  if (spanMs < 10 * 60000 || delta < 2) return null;
  const perHour = round1(delta / (spanMs / HOUR));
  if (perHour <= 0) return null;
  const remainingPct = 100 - window.usedPercent;
  const hitAt = Math.round(now + (remainingPct / perHour) * HOUR);
  return {perHour, hitAt, willHitBeforeReset: hitAt < window.resetsAt};
}

/** Checks if a local state directory or credentials exist for an agent (even if PATH doesn't include it). */
async function hasLocalFootprint(home, agent) {
  const paths = {
    claude: [path.join(home, '.claude', '.credentials.json'), path.join(home, '.claude.json')],
    codex: [path.join(home, '.codex', 'sessions')],
    antigravity: [path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')],
  }[agent] || [];
  for (const p of paths) {
    if (await stat(p).then(() => true, () => false)) return true;
  }
  return false;
}

export function createAiLimits({
  home = os.homedir(),
  config = {},
  fetchImpl = fetch,
  stateFile = path.join(home, '.local/state/homebase/ai-limits.json'),
  installedAgents = async () => TRACKED_AGENTS,
  every = 5 * 60000,
  cacheMs = CACHE_MS,
  now = () => Date.now(),
} = {}) {
  const enabled = config.enabled !== false;
  const claudeApi = config.claudeApi !== false;
  const antigravityApi = config.antigravityApi !== false;
  const warnAt = Array.isArray(config.warnAt) && config.warnAt.length === 2 ? config.warnAt : DEFAULT_WARN_AT;

  let persisted = null;
  let current = {enabled, updatedAt: null, warnAt, agents: []};
  let inflight = null;
  let lastFetchAt = 0;
  const backoffUntil = new Map();
  let saving = Promise.resolve();

  async function loadState() {
    if (persisted) return persisted;
    const raw = await readJsonFile(stateFile);
    persisted = raw && typeof raw === 'object' ? {
      lastGood: raw.lastGood && typeof raw.lastGood === 'object' ? raw.lastGood : {},
      history: raw.history && typeof raw.history === 'object' ? raw.history : {},
    } : {lastGood: {}, history: {}};
    return persisted;
  }

  function saveState() {
    const job = saving.then(async () => {
      await mkdir(path.dirname(stateFile), {recursive: true, mode: 0o700});
      const tmp = `${stateFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      await writeFile(tmp, JSON.stringify(persisted) + '\n', {mode: 0o600});
      await rename(tmp, stateFile);
    });
    saving = job.catch(() => {});
    return job;
  }

  async function readOne(agent, t, force, st) {
    const lastGood = st.lastGood[agent] || null;
    const backedOff = !force && (backoffUntil.get(agent) || 0) > t;
    if (backedOff && lastGood) {
      return hydrateCached(lastGood, t, warnAt, 'Waiting briefly after a recent API error');
    }
    let result;
    if (agent === 'codex') {
      result = await readCodexLimits({home, now: t, warnAt});
    } else if (agent === 'claude') {
      result = await readClaudeLimits({home, apiEnabled: claudeApi, fetchImpl, now: t, lastGood, warnAt});
    } else if (agent === 'antigravity') {
      result = await readAntigravityLimits({home, apiEnabled: antigravityApi, fetchImpl, now: t, lastGood, warnAt});
    } else {
      return null;
    }
    if (result._backoff) backoffUntil.set(agent, t + BACKOFF_MS);
    else backoffUntil.delete(agent);
    delete result._backoff;

    if (result.available && result.source !== 'cache') {
      st.lastGood[agent] = {
        agent: result.agent,
        plan: result.plan,
        asOf: result.asOf,
        extra: result.extra,
        windows: result.windows.map(({forecast: _f, ...w}) => w),
      };
    }

    const histMap = {};
    for (const w of result.windows) {
      const key = `${agent}:${w.id}`;
      if (result.available && !result.stale) {
        st.history[key] = appendSample(st.history[key], {at: result.asOf ?? t, usedPercent: w.usedPercent, resetsAt: w.resetsAt}, t);
      }
      const pts = (st.history[key] || []).filter(p => t - p.at <= KEEP_MS);
      histMap[w.id] = pts;
      w.forecast = computeBurnRate(pts, w, t);
    }
    return {...result, history: histMap};
  }

  async function refreshAll(force = false) {
    if (!enabled) {
      current = {enabled: false, updatedAt: now(), warnAt, agents: []};
      return current;
    }
    const t = now();
    if (!force && current.updatedAt && t - lastFetchAt < cacheMs) return current;
    if (force && current.updatedAt && t - lastFetchAt < FORCE_COOLDOWN_MS) return current;

    const st = await loadState();
    const detected = new Set(await installedAgents().catch(() => TRACKED_AGENTS));
    const active = [];
    for (const a of TRACKED_AGENTS) {
      if (detected.has(a) || await hasLocalFootprint(home, a)) active.push(a);
    }
    const agents = (await Promise.all(active.map(a => readOne(a, t, force, st)))).filter(Boolean);
    lastFetchAt = t;
    current = {enabled: true, updatedAt: t, warnAt, agents};
    await saveState().catch(() => {});
    return current;
  }

  function get({refresh = false} = {}) {
    if (inflight) return refresh ? inflight.then(() => get({refresh: true})) : inflight;
    inflight = refreshAll(refresh).finally(() => { inflight = null; });
    return inflight;
  }

  /** Lightweight in-memory summary included in /api/status (zero I/O). */
  function status() {
    if (!enabled) return [];
    const t = now();
    return current.agents.filter(a => a.available).map(a => {
      const windows = applyWindowResets(a.windows, t, warnAt);
      const top = [...windows].sort((x, y) => y.usedPercent - x.usedPercent)[0] || null;
      return {
        agent: a.agent,
        level: worstLevel(windows),
        maxPercent: top?.usedPercent ?? 0,
        topWindow: top ? {id: top.id, label: top.label, group: top.group || null, usedPercent: top.usedPercent, resetsAt: top.resetsAt} : null,
        stale: a.stale,
      };
    });
  }

  let timer = null;
  return {
    get,
    status,
    start() {
      if (!enabled || timer) return;
      get().catch(() => {});
      timer = setInterval(() => { get({refresh: true}).catch(() => {}); }, every);
      timer.unref();
    },
    stop() { if (timer) { clearInterval(timer); timer = null; } },
  };
}
