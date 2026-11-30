// Subscription usage and rate-limit tracking for coding agents: Claude Code, Codex, and Google Antigravity.
//  - Claude Code: Anthropic's OAuth usage endpoint using ~/.claude/.credentials.json (read-only, never refreshed),
//    falling back to ~/.claude.json's cachedUsageUtilization and Homebase's last good reading.
//  - Codex: ChatGPT's /backend-api/wham/usage + /backend-api/wham/rate-limit-reset-credits using ~/.codex/auth.json
//    (read-only, never refreshed), falling back to local rollout-*.jsonl under ~/.codex/sessions.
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

/** Normalizes Claude Code's `cedar_ember` / `juniper_tide` banked reset grants from /api/oauth/usage?cedar_ember=1. */
export function parseClaudeResetCredits(raw, {now = Date.now()} = {}) {
  const ce = raw?.cedar_ember;
  const jt = raw?.juniper_tide;
  const items = [];
  if (ce && typeof ce === 'object' && Array.isArray(ce.grants)) {
    for (const [idx, g] of ce.grants.entries()) {
      if (!g || typeof g !== 'object' || g.paused) continue;
      const left = typeof g.resets_left === 'number' ? g.resets_left : 0;
      if (left <= 0) continue;
      const expiresAt = parseTimestamp(g.ends_at);
      if (expiresAt != null && expiresAt <= now) continue;
      items.push({
        id: String(g.id || `claude-reset-${idx}`),
        title: typeof g.label === 'string' && g.label.trim() ? g.label.trim() : 'Full limit reset',
        resetType: typeof g.type === 'string' ? g.type : 'full',
        status: 'available',
        count: left,
        grantedAt: parseTimestamp(g.starts_at),
        expiresAt,
      });
    }
  }
  if (jt && typeof jt === 'object' && jt.eligible && jt.available) {
    const expiresAt = parseTimestamp(jt.weekly_resets_at);
    if (expiresAt == null || expiresAt > now) {
      items.push({
        id: 'juniper-weekly-reset',
        title: 'Weekly free reset',
        resetType: 'weekly',
        status: 'available',
        count: typeof jt.resets_per_week === 'number' && jt.resets_per_week > 0 ? jt.resets_per_week : 1,
        grantedAt: null,
        expiresAt,
      });
    }
  }
  if (!items.length) return null;
  items.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  const availableCount = items.reduce((sum, item) => sum + (item.count ?? 1), 0);
  return {availableCount, items};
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
  const resetCredits = parseClaudeResetCredits(u, {now});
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
    resetCredits,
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
    resetCredits: null,
    note: null,
  };
}

/** Normalizes ChatGPT/Codex /backend-api/wham/rate-limit-reset-credits response. */
export function parseCodexResetCredits(raw, {now = Date.now()} = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const list = Array.isArray(raw.credits) ? raw.credits : [];
  const items = list
    .filter(c => c && typeof c === 'object' && c.status === 'available')
    .map((c, idx) => {
      const expiresAt = parseTimestamp(c.expires_at);
      const grantedAt = parseTimestamp(c.granted_at);
      return {
        id: String(c.id || `reset-${idx}`),
        title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : 'Rate limit reset',
        resetType: typeof c.reset_type === 'string' ? c.reset_type : undefined,
        status: 'available',
        grantedAt,
        expiresAt,
      };
    })
    .filter(c => c.expiresAt == null || c.expiresAt > now)
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  const availableCount = typeof raw.available_count === 'number' && Number.isFinite(raw.available_count)
    ? Math.max(items.length, raw.available_count)
    : items.length;
  return {availableCount, items};
}

/** Normalizes ChatGPT/Codex /backend-api/wham/usage (and optional reset-credits) payload. */
export function parseCodexUsage(raw, {now = Date.now(), resetCreditsRaw = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
  if (!raw || typeof raw !== 'object') {
    return {agent: 'codex', available: false, source: 'none', plan: null, asOf: null, stale: false, level: 'ok', windows: [], extra: null, resetCredits: null, note};
  }
  const windows = [];
  const pushWindow = (slot, id, defaultLabel, defaultMinutes, group) => {
    if (!slot || typeof slot !== 'object' || typeof slot.used_percent !== 'number') return;
    const secs = Number(slot.limit_window_seconds);
    const windowMinutes = Number.isFinite(secs) && secs > 0 ? Math.round(secs / 60) : defaultMinutes;
    const resetsAt = parseTimestamp(slot.reset_at)
      ?? (typeof slot.reset_after_seconds === 'number' && Number.isFinite(slot.reset_after_seconds) ? asOf + Math.round(slot.reset_after_seconds * 1000) : null);
    windows.push({
      id,
      label: codexWindowLabel(windowMinutes, defaultLabel),
      ...(group ? {group} : {}),
      windowMinutes,
      usedPercent: clampPct(slot.used_percent),
      resetsAt,
    });
  };
  const rl = raw.rate_limit;
  if (rl && typeof rl === 'object') {
    pushWindow(rl.primary_window, '5h', '5-hour', 300);
    pushWindow(rl.secondary_window, '7d', 'Weekly', 10080);
  }
  const cr = raw.code_review_rate_limit;
  if (cr && typeof cr === 'object') {
    pushWindow(cr.primary_window, 'cr-5h', 'Code review · 5-hour', 300);
    pushWindow(cr.secondary_window, 'cr-7d', 'Code review · Weekly', 10080);
  }
  if (Array.isArray(raw.additional_rate_limits)) {
    for (const item of raw.additional_rate_limits) {
      const name = item?.limit_name || item?.metered_feature || 'Additional';
      const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'extra';
      const sub = item?.rate_limit || item;
      pushWindow(sub?.primary_window, `${slug}-5h`, `${name} · 5-hour`, 300);
      pushWindow(sub?.secondary_window, `${slug}-7d`, `${name} · Weekly`, 10080);
    }
  }
  const normalized = applyWindowResets(windows, now, warnAt);
  let extra = null;
  if (raw.credits?.unlimited) extra = 'Unlimited credits';
  else if (raw.credits?.has_credits && Number(raw.credits.balance) > 0) extra = `Credits: ${raw.credits.balance}`;

  let resetCredits = parseCodexResetCredits(resetCreditsRaw, {now});
  if (!resetCredits && raw.rate_limit_reset_credits && typeof raw.rate_limit_reset_credits.available_count === 'number') {
    resetCredits = {availableCount: Math.max(0, raw.rate_limit_reset_credits.available_count), items: []};
  }
  return {
    agent: 'codex',
    available: normalized.length > 0,
    source: normalized.length ? source : 'none',
    plan: titleWord(raw.plan_type),
    asOf: normalized.length ? asOf : null,
    stale: source === 'cache',
    level: worstLevel(normalized),
    windows: normalized,
    extra,
    resetCredits,
    note,
  };
}

/** Normalizes Antigravity's bankedResets / banked_resets array when returned by RetrieveUserQuotaSummary. */
export function parseAntigravityResetCredits(raw, {now = Date.now()} = {}) {
  const container = raw?.response && typeof raw.response === 'object' ? raw.response : raw;
  const list = Array.isArray(container?.bankedResets) ? container.bankedResets
    : Array.isArray(container?.banked_resets) ? container.banked_resets : [];
  if (!list.length) return null;
  const items = [];
  for (const [idx, b] of list.entries()) {
    if (!b || typeof b !== 'object') continue;
    const count = Number(b.remainingCount ?? b.remaining_count ?? 1);
    if (!Number.isFinite(count) || count <= 0) continue;
    const expiresAt = parseTimestamp(b.expireTime ?? b.expire_time);
    if (expiresAt != null && expiresAt <= now) continue;
    const label = b.displayLabel ?? b.display_label;
    items.push({
      id: String(b.resetId ?? b.reset_id ?? `agy-reset-${idx}`),
      title: typeof label === 'string' && label.trim() ? label.trim() : 'Quota reset',
      status: 'available',
      count,
      grantedAt: null,
      expiresAt,
    });
  }
  if (!items.length) return null;
  items.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return {availableCount: items.reduce((s, i) => s + (i.count ?? 1), 0), items};
}

/** Normalizes Google Antigravity's retrieveUserQuotaSummary (and optional loadCodeAssist tier) response. */
export function parseAntigravityQuota(raw, {now = Date.now(), plan = null, tierInfo = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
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
  const resolvedPlan = tierInfo?.paidTier?.name || tierInfo?.currentTier?.name || plan;
  let extra = null;
  const availCredits = Array.isArray(tierInfo?.paidTier?.availableCredits) ? tierInfo.paidTier.availableCredits : [];
  const creditWithAmt = availCredits.find(c => Number(c?.creditAmount ?? c?.credit_amount) > 0);
  if (creditWithAmt) extra = `${Number(creditWithAmt.creditAmount ?? creditWithAmt.credit_amount).toLocaleString()} AI credits`;
  const resetCredits = parseAntigravityResetCredits(raw, {now});
  return {
    agent: 'antigravity',
    available: normalized.length > 0,
    source: normalized.length ? source : 'none',
    plan: resolvedPlan,
    asOf: normalized.length ? asOf : null,
    stale: source === 'cache',
    level: worstLevel(normalized),
    windows: normalized,
    extra,
    resetCredits,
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
  let resetCredits = null;
  if (lastGood.resetCredits) {
    const items = (lastGood.resetCredits.items || []).filter(c => c.expiresAt == null || c.expiresAt > now);
    const availableCount = lastGood.resetCredits.items?.length
      ? items.reduce((s, c) => s + (c.count ?? 1), 0)
      : (lastGood.resetCredits.availableCount || 0);
    if (availableCount > 0 || items.length > 0) resetCredits = {availableCount, items};
  }
  return {
    ...lastGood,
    available: true,
    source: 'cache',
    stale: true,
    level: worstLevel(windows),
    windows,
    resetCredits,
    note,
  };
}

/** Reads Codex rate limits locally from ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (newest first). */
export async function readCodexLocalLimits({home = os.homedir(), now = Date.now(), maxFiles = 15, warnAt = DEFAULT_WARN_AT} = {}) {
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
    return {agent: 'codex', available: false, source: 'none', plan: null, asOf: null, stale: false, level: 'ok', windows: [], extra: null, resetCredits: null, note: 'No Codex sessions recorded yet'};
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
  return {agent: 'codex', available: false, source: 'none', plan: null, asOf: null, stale: false, level: 'ok', windows: [], extra: null, resetCredits: null, note: 'No rate-limit readings in recent Codex sessions'};
}

/** Reads Codex limits online via ChatGPT's WHAM usage + reset-credits endpoints, falling back to local logs / lastGood. */
export async function readCodexLimits({home = os.homedir(), apiEnabled = true, fetchImpl = fetch, now = Date.now(), maxFiles = 15, lastGood = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const fallback = async reason => {
    const local = await readCodexLocalLimits({home, now, maxFiles, warnAt});
    const cached = hydrateCached(lastGood, now, warnAt, reason);
    if (local.available && cached?.available) {
      if ((local.asOf ?? 0) >= (cached.asOf ?? 0)) {
        return {...local, resetCredits: cached.resetCredits, note: reason};
      }
      return cached;
    }
    if (local.available) return {...local, note: reason};
    if (cached?.available) return cached;
    return {...local, note: reason || local.note};
  };

  if (!apiEnabled) {
    const local = await readCodexLocalLimits({home, now, maxFiles, warnAt});
    return local.available ? local : (hydrateCached(lastGood, now, warnAt, 'Live API polling disabled in config') || local);
  }

  const auth = await readJsonFile(path.join(home, '.codex', 'auth.json'));
  const token = auth?.tokens?.access_token;
  const accountId = auth?.tokens?.account_id;
  if (!token) return fallback(null);

  const headers = {
    Authorization: `Bearer ${token}`,
    ...(accountId ? {'ChatGPT-Account-Id': accountId} : {}),
    'User-Agent': 'codex-cli/0.170',
    Accept: 'application/json',
  };

  try {
    const [usageRes, creditsRes] = await Promise.all([
      fetchImpl('https://chatgpt.com/backend-api/wham/usage', {headers, signal: AbortSignal.timeout(API_TIMEOUT_MS)}),
      fetchImpl('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits', {headers, signal: AbortSignal.timeout(API_TIMEOUT_MS)}).catch(() => null),
    ]);
    if (usageRes.status === 401 || usageRes.status === 403) {
      return fallback('Sign-in token expired — open Codex once to refresh');
    }
    if (!usageRes.ok) {
      const err = await fallback(`Usage API returned HTTP ${usageRes.status}`);
      return {...err, _backoff: usageRes.status === 429 || usageRes.status >= 500};
    }
    const usageData = await usageRes.json();
    const creditsData = creditsRes?.ok ? await creditsRes.json().catch(() => null) : null;
    const parsed = parseCodexUsage(usageData, {now, resetCreditsRaw: creditsData, source: 'api', asOf: now, warnAt});
    if (!parsed.available) return fallback('Usage API returned no limit windows');
    return parsed;
  } catch (e) {
    const err = await fallback(e?.name === 'TimeoutError' ? 'Codex usage API timed out' : 'Could not reach Codex usage API');
    return {...err, _backoff: true};
  }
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
    const r = await fetchImpl('https://api.anthropic.com/api/oauth/usage?cedar_ember=1', {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-cli/2.1.332 (external, cli)',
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
    const agyHeaders = {
      Authorization: `Bearer ${token.access_token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'antigravity/cli/1.5.20',
      Accept: 'application/json',
    };
    const [r, tierRes] = await Promise.all([
      fetchImpl('https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary', {
        method: 'POST',
        headers: agyHeaders,
        body: JSON.stringify({project: 'aicode-consumers'}),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      }),
      fetchImpl('https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', {
        method: 'POST',
        headers: agyHeaders,
        body: JSON.stringify({metadata: {ideType: 'ANTIGRAVITY'}}),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      }).catch(() => null),
    ]);
    if (r.status === 401 || r.status === 403) {
      return fallback('Sign-in token expired — open Antigravity once to refresh');
    }
    if (!r.ok) {
      const err = fallback(`Quota API returned HTTP ${r.status}`);
      return {...err, _backoff: r.status === 429 || r.status >= 500};
    }
    const data = await r.json();
    const tierInfo = tierRes?.ok ? await tierRes.json().catch(() => null) : null;
    const parsed = parseAntigravityQuota(data, {now, plan, tierInfo, source: 'api', asOf: now, warnAt});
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
 * Requires enough observation span for the window size so short bursts don't create noisy weekly forecasts.
 */
export function computeBurnRate(samples, window, now = Date.now()) {
  if (!window || window.usedPercent <= 0 || window.usedPercent >= 100 || !window.resetsAt || window.resetsAt <= now) return null;
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const isLong = (window.windowMinutes || 300) >= 1440;
  const minSpanMs = isLong ? 3 * HOUR : 15 * 60000;
  const minUsed = isLong ? 25 : 15;
  if (window.usedPercent < minUsed) return null;
  // Filter to samples belonging to the same reset window (resetsAt within ±3 min).
  const cycle = samples.filter(s => s.resetsAt != null && Math.abs(s.resetsAt - window.resetsAt) <= 180000 && s.at <= now);
  if (cycle.length < 2) return null;
  const first = cycle[0], last = cycle.at(-1);
  const spanMs = last.at - first.at;
  const delta = last.usedPercent - first.usedPercent;
  if (spanMs < minSpanMs || delta < 3) return null;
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
    codex: [path.join(home, '.codex', 'auth.json'), path.join(home, '.codex', 'sessions')],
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
  const codexApi = config.codexApi !== false;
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
      result = await readCodexLimits({home, apiEnabled: codexApi, fetchImpl, now: t, lastGood, warnAt});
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
        ...(result.resetCredits ? {resetCredits: result.resetCredits} : {}),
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
