import {mkdir, open, readdir, readFile, rename, stat, writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createIntegration} from './integration.mjs';

export const TRACKED_AGENTS = ['claude', 'codex', 'antigravity'];
export const DEFAULT_WARN_AT = [80, 95];

const DAY = 86400000, HOUR = 3600000, KEEP_MS = 7 * DAY, MAX_POINTS = 500, SAMPLE_GAP_MS = 600000;
const CACHE_MS = 180000, FORCE_COOLDOWN_MS = 10000, BACKOFF_MS = 600000, API_TIMEOUT_MS = 10000, TAIL_BYTES = 262144, TOKEN_MARGIN_MS = 30000;
const STALE_AFTER_MS = 30 * 60 * 1000;

const round1 = v => Math.round(v * 10) / 10;
const clampPct = v => round1(Math.min(100, Math.max(0, Number(v) || 0)));
const titleWord = s => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : null);
const readJsonFile = async p => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } };
function parseTimestamp(v) {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.round(v) : Math.round(v * 1000);
  if (typeof v === 'string' && v.trim()) { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
}
export function levelOfWindow(usedPercent, warnAt = DEFAULT_WARN_AT) {
  if (usedPercent == null || !Number.isFinite(usedPercent)) return 'ok';
  return usedPercent >= warnAt[1] ? 'critical' : usedPercent >= warnAt[0] ? 'warn' : 'ok';
}
const worstLevel = ws => ws.some(w => w.level === 'critical') ? 'critical' : ws.some(w => w.level === 'warn') ? 'warn' : 'ok';
export function applyWindowResets(windows, now = Date.now(), warnAt = DEFAULT_WARN_AT) {
  return windows.map(w => {
    const expired = w.resetsAt != null && w.resetsAt <= now, usedPercent = expired ? 0 : clampPct(w.usedPercent);
    return {...w, usedPercent, reset: expired || undefined, level: levelOfWindow(usedPercent, warnAt)};
  });
}
const emptyResult = (agent, plan, note) => ({agent, available: false, source: 'none', plan, asOf: null, stale: false, level: 'ok', windows: [], extra: null, resetCredits: null, note});
const mkResult = (agent, windows, {now, plan, source, asOf, extra, resetCredits = null, note, warnAt}) => {
  const norm = applyWindowResets(windows, now, warnAt);
  return {agent, available: norm.length > 0, source: norm.length ? source : 'none', plan, asOf: norm.length ? asOf : null, stale: source === 'cache', level: worstLevel(norm), windows: norm, extra, resetCredits, note};
};

function formatClaudePlan(subType, tier) {
  const base = titleWord(subType), mult = typeof tier === 'string' ? tier.match(/(\d+)x\b/i)?.[1] : null;
  return base && mult ? `${base} ${mult}×` : base || null;
}
export function parseClaudeResetCredits(raw, {now = Date.now()} = {}) {
  const items = [], ce = raw?.cedar_ember, jt = raw?.juniper_tide;
  if (ce && typeof ce === 'object' && Array.isArray(ce.grants)) {
    for (const [i, g] of ce.grants.entries()) {
      if (!g || typeof g !== 'object' || g.paused) continue;
      const count = typeof g.resets_left === 'number' ? g.resets_left : 0, expiresAt = parseTimestamp(g.ends_at);
      if (count <= 0 || (expiresAt != null && expiresAt <= now)) continue;
      items.push({id: String(g.id || `claude-reset-${i}`), title: typeof g.label === 'string' && g.label.trim() ? g.label.trim() : 'Full limit reset', resetType: typeof g.type === 'string' ? g.type : 'full', status: 'available', count, grantedAt: parseTimestamp(g.starts_at), expiresAt});
    }
  }
  if (jt && typeof jt === 'object' && jt.eligible && jt.available) {
    const expiresAt = parseTimestamp(jt.weekly_resets_at);
    if (expiresAt == null || expiresAt > now) items.push({id: 'juniper-weekly-reset', title: 'Weekly free reset', resetType: 'weekly', status: 'available', count: typeof jt.resets_per_week === 'number' && jt.resets_per_week > 0 ? jt.resets_per_week : 1, grantedAt: null, expiresAt});
  }
  if (!items.length) return null;
  items.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return {availableCount: items.reduce((s, it) => s + (it.count ?? 1), 0), items};
}

export function parseClaudeUsage(raw, {now = Date.now(), plan = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const u = raw && typeof raw === 'object' ? raw : null, windows = [];
  if (u) {
    for (const [k, id, label, windowMinutes] of [['five_hour', '5h', '5-hour', 300], ['seven_day', '7d', 'Weekly', 10080], ['seven_day_sonnet', '7d-sonnet', 'Weekly · Sonnet', 10080], ['seven_day_opus', '7d-opus', 'Weekly · Opus', 10080], ['seven_day_oauth_apps', '7d-apps', 'Weekly · Apps', 10080], ['seven_day_cowork', '7d-cowork', 'Weekly · Cowork', 10080]]) {
      const e = u[k]; if (e && typeof e === 'object' && typeof e.utilization === 'number') windows.push({id, label, windowMinutes, usedPercent: clampPct(e.utilization), resetsAt: parseTimestamp(e.resets_at)});
    }
    if (!windows.length && Array.isArray(u.limits)) {
      const map = {session: ['5h', '5-hour', 300], weekly_all: ['7d', 'Weekly', 10080]};
      for (const it of u.limits) {
        if (!it || typeof it.percent !== 'number') continue;
        const [id, label, windowMinutes] = map[it.kind] || [String(it.kind || 'limit'), titleWord(String(it.kind || 'Limit')), it.group === 'weekly' ? 10080 : 300];
        windows.push({id, label, windowMinutes, usedPercent: clampPct(it.percent), resetsAt: parseTimestamp(it.resets_at)});
      }
    }
  }
  const ex = u?.extra_usage;
  const extra = ex?.is_enabled ? (ex.spend_limit_reached ? 'Extra usage limit reached' : typeof ex.utilization === 'number' ? `Extra usage ${clampPct(ex.utilization)}%` : 'Extra usage enabled') : null;
  return mkResult('claude', windows, {now, plan, source, asOf, extra, resetCredits: parseClaudeResetCredits(u, {now}), note, warnAt});
}

const codexLabel = (m, fb) => !Number.isFinite(m) || m <= 0 ? fb : m === 300 ? '5-hour' : m === 10080 ? 'Weekly' : m % 1440 === 0 ? `${m / 1440}-day` : m % 60 === 0 ? `${m / 60}-hour` : `${m}-min`;
const codexExtra = c => c?.unlimited ? 'Unlimited credits' : c?.has_credits && Number(c.balance) > 0 ? `Credits: ${c.balance}` : null;

export function parseCodexRateLimits(event, {now = Date.now(), fallbackAt = now, warnAt = DEFAULT_WARN_AT} = {}) {
  const rl = event?.payload?.rate_limits; if (!rl || typeof rl !== 'object') return null;
  const eventAt = parseTimestamp(event?.timestamp) ?? fallbackAt, windows = [];
  for (const [slot, id, label, dm] of [[rl.primary, '5h', '5-hour', 300], [rl.secondary, '7d', 'Weekly', 10080]]) {
    if (!slot || typeof slot !== 'object' || typeof slot.used_percent !== 'number') continue;
    const wm = Number.isFinite(slot.window_minutes) && slot.window_minutes > 0 ? slot.window_minutes : dm;
    const resetsAt = parseTimestamp(slot.resets_at) ?? (typeof slot.resets_in_seconds === 'number' && Number.isFinite(slot.resets_in_seconds) ? eventAt + Math.round(slot.resets_in_seconds * 1000) : null);
    windows.push({id, label: codexLabel(wm, label), windowMinutes: wm, usedPercent: clampPct(slot.used_percent), resetsAt});
  }
  if (!windows.length) return null;
  const norm = applyWindowResets(windows, now, warnAt);
  return {agent: 'codex', available: true, source: 'local-log', plan: titleWord(rl.plan_type), asOf: eventAt, stale: norm.some(w => w.usedPercent > 0 && !w.reset) && now - eventAt > DAY, level: worstLevel(norm), windows: norm, extra: codexExtra(rl.credits), resetCredits: null, note: null};
}

export function parseCodexResetCredits(raw, {now = Date.now()} = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const items = (Array.isArray(raw.credits) ? raw.credits : []).filter(c => c && typeof c === 'object' && c.status === 'available').map((c, i) => ({
    id: String(c.id || `reset-${i}`), title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : 'Rate limit reset',
    resetType: typeof c.reset_type === 'string' ? c.reset_type : undefined, status: 'available', grantedAt: parseTimestamp(c.granted_at), expiresAt: parseTimestamp(c.expires_at),
  })).filter(c => c.expiresAt == null || c.expiresAt > now).sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return {availableCount: typeof raw.available_count === 'number' && Number.isFinite(raw.available_count) ? Math.max(items.length, raw.available_count) : items.length, items};
}

export function parseCodexUsage(raw, {now = Date.now(), resetCreditsRaw = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
  if (!raw || typeof raw !== 'object') return emptyResult('codex', null, note);
  const windows = [];
  const push = (slot, id, dl, dm, group) => {
    if (!slot || typeof slot !== 'object' || typeof slot.used_percent !== 'number') return;
    const secs = Number(slot.limit_window_seconds), wm = Number.isFinite(secs) && secs > 0 ? Math.round(secs / 60) : dm;
    const resetsAt = parseTimestamp(slot.reset_at) ?? (typeof slot.reset_after_seconds === 'number' && Number.isFinite(slot.reset_after_seconds) ? asOf + Math.round(slot.reset_after_seconds * 1000) : null);
    windows.push({id, label: codexLabel(wm, dl), ...(group ? {group} : {}), windowMinutes: wm, usedPercent: clampPct(slot.used_percent), resetsAt});
  };
  if (raw.rate_limit && typeof raw.rate_limit === 'object') { push(raw.rate_limit.primary_window, '5h', '5-hour', 300); push(raw.rate_limit.secondary_window, '7d', 'Weekly', 10080); }
  if (raw.code_review_rate_limit && typeof raw.code_review_rate_limit === 'object') { push(raw.code_review_rate_limit.primary_window, 'cr-5h', 'Code review · 5-hour', 300); push(raw.code_review_rate_limit.secondary_window, 'cr-7d', 'Code review · Weekly', 10080); }
  for (const item of Array.isArray(raw.additional_rate_limits) ? raw.additional_rate_limits : []) {
    const nm = item?.limit_name || item?.metered_feature || 'Additional', slug = String(nm).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'extra', sub = item?.rate_limit || item;
    push(sub?.primary_window, `${slug}-5h`, `${nm} · 5-hour`, 300); push(sub?.secondary_window, `${slug}-7d`, `${nm} · Weekly`, 10080);
  }
  let rc = parseCodexResetCredits(resetCreditsRaw, {now});
  if (!rc && typeof raw.rate_limit_reset_credits?.available_count === 'number') rc = {availableCount: Math.max(0, raw.rate_limit_reset_credits.available_count), items: []};
  return mkResult('codex', windows, {now, plan: titleWord(raw.plan_type), source, asOf, extra: codexExtra(raw.credits), resetCredits: rc, note, warnAt});
}

export function parseAntigravityResetCredits(raw, {now = Date.now()} = {}) {
  const c = raw?.response && typeof raw.response === 'object' ? raw.response : raw;
  const list = Array.isArray(c?.bankedResets) ? c.bankedResets : Array.isArray(c?.banked_resets) ? c.banked_resets : [];
  const items = [];
  for (const [i, b] of list.entries()) {
    if (!b || typeof b !== 'object') continue;
    const count = Number(b.remainingCount ?? b.remaining_count ?? 1), expiresAt = parseTimestamp(b.expireTime ?? b.expire_time);
    if (!Number.isFinite(count) || count <= 0 || (expiresAt != null && expiresAt <= now)) continue;
    const lbl = b.displayLabel ?? b.display_label;
    items.push({id: String(b.resetId ?? b.reset_id ?? `agy-reset-${i}`), title: typeof lbl === 'string' && lbl.trim() ? lbl.trim() : 'Quota reset', status: 'available', count, grantedAt: null, expiresAt});
  }
  if (!items.length) return null;
  items.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return {availableCount: items.reduce((s, it) => s + (it.count ?? 1), 0), items};
}

export function parseAntigravityQuota(raw, {now = Date.now(), plan = null, tierInfo = null, source = 'api', asOf = now, note = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const groups = Array.isArray(raw?.groups) ? raw.groups : Array.isArray(raw?.response?.groups) ? raw.response.groups : [], windows = [];
  for (const g of groups) {
    const group = g?.displayName || 'Models', groupNote = typeof g?.description === 'string' ? g.description.replace(/^Models within this group:\s*/i, '').trim() : undefined;
    windows.push(...(Array.isArray(g?.buckets) ? g.buckets : []).map(b => {
      if (!b || typeof b.remainingFraction !== 'number') return null;
      const win = String(b.window || '').toLowerCase(), wm = win === 'weekly' ? 10080 : 300;
      const label = win === '5h' ? '5-hour' : win === 'weekly' ? 'Weekly' : (b.displayName || b.window || 'Limit');
      return {id: String(b.bucketId || `${group.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win || 'limit'}`), label, group, ...(groupNote ? {groupNote} : {}), windowMinutes: wm, usedPercent: clampPct((1 - b.remainingFraction) * 100), resetsAt: parseTimestamp(b.resetTime)};
    }).filter(Boolean).sort((a, b) => a.windowMinutes - b.windowMinutes));
  }
  const avail = Array.isArray(tierInfo?.paidTier?.availableCredits) ? tierInfo.paidTier.availableCredits : [];
  const cred = avail.find(c => Number(c?.creditAmount ?? c?.credit_amount) > 0);
  const extra = cred ? `${Number(cred.creditAmount ?? cred.credit_amount).toLocaleString()} AI credits` : null;
  return mkResult('antigravity', windows, {now, plan: tierInfo?.paidTier?.name || tierInfo?.currentTier?.name || plan, source, asOf, extra, resetCredits: parseAntigravityResetCredits(raw, {now}), note, warnAt});
}

async function readTail(filePath, maxBytes = TAIL_BYTES) {
  const fh = await open(filePath, 'r');
  try {
    const info = await fh.stat(), start = Math.max(0, info.size - maxBytes), len = info.size - start;
    if (len <= 0) return {text: '', mtimeMs: info.mtimeMs};
    const buf = Buffer.allocUnsafe(len), {bytesRead} = await fh.read(buf, 0, len, start);
    return {text: buf.subarray(0, bytesRead).toString('utf8'), mtimeMs: info.mtimeMs};
  } finally { await fh.close(); }
}

function hydrateCached(lastGood, now, warnAt, note) {
  if (!lastGood || !Array.isArray(lastGood.windows) || !lastGood.windows.length) return null;
  const windows = applyWindowResets(lastGood.windows, now, warnAt);
  let resetCredits = null;
  if (lastGood.resetCredits) {
    const items = (lastGood.resetCredits.items || []).filter(c => c.expiresAt == null || c.expiresAt > now);
    const availableCount = lastGood.resetCredits.items?.length ? items.reduce((s, c) => s + (c.count ?? 1), 0) : (lastGood.resetCredits.availableCount || 0);
    if (availableCount > 0 || items.length > 0) resetCredits = {availableCount, items};
  }
  return {...lastGood, available: true, source: 'cache', stale: true, level: worstLevel(windows), windows, resetCredits, note};
}

function resultHealthState(result, t) {
  if (!result.available) return 'unavailable';
  if (result.source !== 'cache' && !result.stale) return 'healthy';
  return t - (result.asOf ?? 0) > STALE_AFTER_MS ? 'stale' : 'degraded';
}

export async function readCodexLocalLimits({home = os.homedir(), now = Date.now(), maxFiles = 15, warnAt = DEFAULT_WARN_AT} = {}) {
  const base = path.join(home, '.codex', 'sessions'), candidates = [];
  const dir = async (p, re) => (await readdir(p).catch(() => [])).filter(x => re.test(x)).sort().reverse();
  outer: for (const y of await dir(base, /^\d{4}$/)) for (const m of await dir(path.join(base, y), /^\d{2}$/)) for (const d of await dir(path.join(base, y, m), /^\d{2}$/)) {
    for (const f of await dir(path.join(base, y, m, d), /\.jsonl$/)) { candidates.push(path.join(base, y, m, d, f)); if (candidates.length >= maxFiles) break outer; }
  }
  if (!candidates.length) return emptyResult('codex', null, 'No Codex sessions recorded yet');
  let best = null;
  for (const [idx, file] of candidates.entries()) {
    let tail; try { tail = await readTail(file); } catch { continue; }
    for (const line of tail.text.split('\n').reverse()) {
      const s = line.trim(); if (!s || !s.includes('"rate_limits"')) continue;
      let obj; try { obj = JSON.parse(s); } catch { continue; }
      if (obj?.type !== 'event_msg' || obj?.payload?.type !== 'token_count') continue;
      const parsed = parseCodexRateLimits(obj, {now, fallbackAt: tail.mtimeMs, warnAt});
      if (parsed) { if (!best || (parsed.asOf ?? 0) > (best.asOf ?? 0)) best = parsed; break; }
    }
    if (best && idx >= 2) break;
  }
  return best || emptyResult('codex', null, 'No rate-limit readings in recent Codex sessions');
}

export async function readCodexLimits({home = os.homedir(), apiEnabled = true, fetchImpl = fetch, now = Date.now(), maxFiles = 15, lastGood = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const fallback = async reason => {
    const local = await readCodexLocalLimits({home, now, maxFiles, warnAt}), cached = hydrateCached(lastGood, now, warnAt, reason);
    if (local.available && cached?.available) return (local.asOf ?? 0) >= (cached.asOf ?? 0) ? {...local, resetCredits: cached.resetCredits, note: reason} : cached;
    return local.available ? {...local, note: reason} : cached?.available ? cached : {...local, note: reason || local.note};
  };
  if (!apiEnabled) { const local = await readCodexLocalLimits({home, now, maxFiles, warnAt}); return local.available ? local : (hydrateCached(lastGood, now, warnAt, 'Live API polling disabled in config') || local); }
  const auth = await readJsonFile(path.join(home, '.codex', 'auth.json')), token = auth?.tokens?.access_token, accountId = auth?.tokens?.account_id;
  if (!token) return fallback(null);
  const headers = {Authorization: `Bearer ${token}`, ...(accountId ? {'ChatGPT-Account-Id': accountId} : {}), 'User-Agent': 'codex-cli/0.170', Accept: 'application/json'};
  try {
    const [uRes, cRes] = await Promise.all([
      fetchImpl('https://chatgpt.com/backend-api/wham/usage', {headers, signal: AbortSignal.timeout(API_TIMEOUT_MS)}),
      fetchImpl('https://chatgpt.com/backend-api/wham/rate-limit-reset-credits', {headers, signal: AbortSignal.timeout(API_TIMEOUT_MS)}).catch(() => null),
    ]);
    if (uRes.status === 401 || uRes.status === 403) return fallback('Sign-in token expired — open Codex once to refresh');
    if (!uRes.ok) return {...await fallback(`Usage API returned HTTP ${uRes.status}`), _backoff: uRes.status === 429 || uRes.status >= 500};
    const parsed = parseCodexUsage(await uRes.json(), {now, resetCreditsRaw: cRes?.ok ? await cRes.json().catch(() => null) : null, source: 'api', asOf: now, warnAt});
    return parsed.available ? parsed : fallback('Usage API returned no limit windows');
  } catch (e) { return {...await fallback(e?.name === 'TimeoutError' ? 'Codex usage API timed out' : 'Could not reach Codex usage API'), _backoff: true}; }
}

export async function readClaudeLimits({home = os.homedir(), apiEnabled = true, fetchImpl = fetch, now = Date.now(), lastGood = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const oauth = (await readJsonFile(path.join(home, '.claude', '.credentials.json')))?.claudeAiOauth;
  const plan = formatClaudePlan(oauth?.subscriptionType, oauth?.rateLimitTier);
  const fallback = async reason => {
    const cached = (await readJsonFile(path.join(home, '.claude.json')))?.cachedUsageUtilization;
    const fromFile = cached?.utilization ? parseClaudeUsage(cached.utilization, {now, plan, source: 'cache', asOf: parseTimestamp(cached.fetchedAtMs) ?? now, note: reason, warnAt}) : null;
    const fromLast = hydrateCached(lastGood, now, warnAt, reason);
    if (fromFile?.available && fromLast?.available) return (fromFile.asOf ?? 0) >= (fromLast.asOf ?? 0) ? fromFile : fromLast;
    return fromFile?.available ? fromFile : fromLast?.available ? fromLast : {...emptyResult('claude', plan, reason), resetCredits: undefined};
  };
  if (!oauth?.accessToken) return fallback('Not signed in to Claude Code');
  if (!apiEnabled) return fallback('Live API polling disabled in config');
  const exp = parseTimestamp(oauth.expiresAt);
  if (exp != null && exp <= now + TOKEN_MARGIN_MS) return fallback('Sign-in token expired — open Claude Code once to refresh');
  try {
    const r = await fetchImpl('https://api.anthropic.com/api/oauth/usage?cedar_ember=1', {headers: {Authorization: `Bearer ${oauth.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-cli/2.1.332 (external, cli)', Accept: 'application/json'}, signal: AbortSignal.timeout(API_TIMEOUT_MS)});
    if (r.status === 401 || r.status === 403) return fallback('Sign-in token expired — open Claude Code once to refresh');
    if (!r.ok) return {...await fallback(`Usage API returned HTTP ${r.status}`), _backoff: r.status === 429 || r.status >= 500};
    const parsed = parseClaudeUsage(await r.json(), {now, plan, source: 'api', asOf: now, warnAt});
    return parsed.available ? parsed : fallback('Usage API returned no limit windows');
  } catch (e) { return {...await fallback(e?.name === 'TimeoutError' ? 'Usage API timed out' : 'Could not reach Anthropic usage API'), _backoff: true}; }
}

export async function readAntigravityLimits({home = os.homedir(), apiEnabled = true, fetchImpl = fetch, now = Date.now(), lastGood = null, warnAt = DEFAULT_WARN_AT} = {}) {
  const auth = await readJsonFile(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), token = auth?.token, plan = titleWord(auth?.auth_method);
  const fallback = reason => hydrateCached(lastGood, now, warnAt, reason) || {...emptyResult('antigravity', plan, reason), resetCredits: undefined};
  if (!token?.access_token) return fallback('Not signed in to Antigravity');
  if (!apiEnabled) return fallback('Live API polling disabled in config');
  const exp = parseTimestamp(token.expiry);
  if (exp != null && exp <= now + TOKEN_MARGIN_MS) return fallback('Sign-in token expired — open Antigravity once to refresh');
  try {
    const headers = {Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json', 'User-Agent': 'antigravity/cli/1.5.20', Accept: 'application/json'};
    const [r, tRes] = await Promise.all([
      fetchImpl('https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary', {method: 'POST', headers, body: JSON.stringify({project: 'aicode-consumers'}), signal: AbortSignal.timeout(API_TIMEOUT_MS)}),
      fetchImpl('https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', {method: 'POST', headers, body: JSON.stringify({metadata: {ideType: 'ANTIGRAVITY'}}), signal: AbortSignal.timeout(API_TIMEOUT_MS)}).catch(() => null),
    ]);
    if (r.status === 401 || r.status === 403) return fallback('Sign-in token expired — open Antigravity once to refresh');
    if (!r.ok) return {...fallback(`Quota API returned HTTP ${r.status}`), _backoff: r.status === 429 || r.status >= 500};
    const parsed = parseAntigravityQuota(await r.json(), {now, plan, tierInfo: tRes?.ok ? await tRes.json().catch(() => null) : null, source: 'api', asOf: now, warnAt});
    return parsed.available ? parsed : fallback('Quota API returned no limit buckets');
  } catch (e) { return {...fallback(e?.name === 'TimeoutError' ? 'Quota API timed out' : 'Could not reach Antigravity quota API'), _backoff: true}; }
}

export function appendSample(points = [], sample, now = sample.at) {
  const kept = points.filter(p => now - p.at <= KEEP_MS), last = kept.at(-1);
  if (last) {
    const sameReset = (last.resetsAt == null && sample.resetsAt == null) || (last.resetsAt != null && sample.resetsAt != null && Math.abs(last.resetsAt - sample.resetsAt) < 120000);
    if (sameReset && sample.at - last.at < SAMPLE_GAP_MS && Math.abs(sample.usedPercent - last.usedPercent) < 2) return kept.slice(-MAX_POINTS);
  }
  return [...kept, {at: sample.at, usedPercent: sample.usedPercent, resetsAt: sample.resetsAt}].slice(-MAX_POINTS);
}

export function computeBurnRate(samples, window, now = Date.now()) {
  if (!window || window.usedPercent <= 0 || window.usedPercent >= 100 || !window.resetsAt || window.resetsAt <= now || !Array.isArray(samples) || samples.length < 2) return null;
  const isLong = (window.windowMinutes || 300) >= 1440;
  if (window.usedPercent < (isLong ? 25 : 15)) return null;
  const cycle = samples.filter(s => s.resetsAt != null && Math.abs(s.resetsAt - window.resetsAt) <= 180000 && s.at <= now);
  if (cycle.length < 2) return null;
  const spanMs = cycle.at(-1).at - cycle[0].at, delta = cycle.at(-1).usedPercent - cycle[0].usedPercent;
  if (spanMs < (isLong ? 3 * HOUR : 900000) || delta < 3) return null;
  const perHour = round1(delta / (spanMs / HOUR)); if (perHour <= 0) return null;
  const hitAt = Math.round(now + ((100 - window.usedPercent) / perHour) * HOUR);
  return {perHour, hitAt, willHitBeforeReset: hitAt < window.resetsAt};
}

async function hasLocalFootprint(home, agent) {
  const map = {claude: ['.claude/.credentials.json', '.claude.json'], codex: ['.codex/auth.json', '.codex/sessions'], antigravity: ['.gemini/antigravity-cli/antigravity-oauth-token']};
  for (const rel of map[agent] || []) if (await stat(path.join(home, rel)).then(() => true, () => false)) return true;
  return false;
}

export function createAiLimits({home = os.homedir(), config = {}, fetchImpl = fetch, stateFile = path.join(home, '.local/state/homebase/ai-limits.json'), installedAgents = async () => TRACKED_AGENTS, every = 300000, cacheMs = CACHE_MS, now = () => Date.now(), random = Math.random} = {}) {
  const enabled = config.enabled !== false, warnAt = Array.isArray(config.warnAt) && config.warnAt.length === 2 ? config.warnAt : DEFAULT_WARN_AT;
  let persisted = null, current = {enabled, updatedAt: null, warnAt, agents: []}, inflight = null, lastFetchAt = 0, saving = Promise.resolve(), timer = null;
  const providers = {
    codex: createProvider('codex', readCodexLimits, config.codexApi !== false),
    claude: createProvider('claude', readClaudeLimits, config.claudeApi !== false),
    antigravity: createProvider('antigravity', readAntigravityLimits, config.antigravityApi !== false),
  };

  async function loadState() {
    if (persisted) return persisted;
    const raw = await readJsonFile(stateFile);
    return (persisted = {lastGood: raw?.lastGood && typeof raw.lastGood === 'object' ? raw.lastGood : {}, history: raw?.history && typeof raw.history === 'object' ? raw.history : {}});
  }
  function saveState() {
    const job = saving.then(async () => {
      await mkdir(path.dirname(stateFile), {recursive: true, mode: 0o700});
      const tmp = `${stateFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      await writeFile(tmp, JSON.stringify(persisted) + '\n', {mode: 0o600}); await rename(tmp, stateFile);
    });
    saving = job.catch(() => {}); return job;
  }
  function createProvider(agent, read, apiEnabled) {
    let collected = false;
    const integration = createIntegration({
      name: agent,
      collect: () => {
        collected = true;
        return read({home, apiEnabled, fetchImpl, now: now(), lastGood: persisted.lastGood[agent] ?? null, warnAt});
      },
      timeoutMs: API_TIMEOUT_MS + 5000,
      baseBackoffMs: BACKOFF_MS,
      maxBackoffMs: HOUR,
      failureThreshold: 3,
      staleAfterMs: STALE_AFTER_MS,
      validate: r => !!r && typeof r === 'object' && Array.isArray(r.windows),
      softFailure: r => r?._backoff ? (r.note || 'backoff') : null,
      now,
      random,
    });

    return async function readOne(t, force, st) {
      collected = false;
      const {value, health: integrationHealth} = await integration.run({force});
      const {failures, nextAttemptAt} = integrationHealth;
      let {reason} = integrationHealth;
      let result;
      try {
        let reading = value;
        if (!collected) {
          const note = 'Waiting briefly after a recent API error';
          reading = hydrateCached(st.lastGood[agent], t, warnAt, note) || emptyResult(agent, null, note);
        } else if (!value || (failures > 0 && !value._backoff)) {
          // On hard failure the primitive can return its previous value.
          reading = hydrateCached(st.lastGood[agent], t, warnAt, reason) || emptyResult(agent, null, reason);
        }

        const {_backoff, ...data} = reading;
        result = data;
        if (collected) {
          const history = {};
          const windows = data.windows.map(w => {
            const k = `${agent}:${w.id}`;
            if (data.available && !data.stale) st.history[k] = appendSample(st.history[k], {at: data.asOf ?? t, usedPercent: w.usedPercent, resetsAt: w.resetsAt}, t);
            const pts = (st.history[k] || []).filter(p => t - p.at <= KEEP_MS);
            history[w.id] = pts;
            return {...w, forecast: computeBurnRate(pts, w, t)};
          });
          if (data.available && data.source !== 'cache') {
            st.lastGood[agent] = {agent: data.agent, plan: data.plan, asOf: data.asOf, extra: data.extra, ...(data.resetCredits ? {resetCredits: data.resetCredits} : {}), windows: data.windows.map(({forecast: _f, ...w}) => w)};
          }
          result = {...data, windows, history};
        }
      } catch {
        reason = 'Unexpected data';
        result = emptyResult(agent, null, reason);
      }
      const asOf = result.asOf ?? null;
      const source = !result.available ? 'none' : result.source === 'cache' ? 'cache' : 'live';
      const health = {state: resultHealthState(result, t), source, asOf, failures, reason, nextAttemptAt};
      return {...result, health};
    };
  }
  async function refreshAll(force = false) {
    if (!enabled) return (current = {enabled: false, updatedAt: now(), warnAt, agents: []});
    const t = now();
    if (current.updatedAt && t - lastFetchAt < (force ? FORCE_COOLDOWN_MS : cacheMs)) {
      const agents = current.agents.map(a => {
        const state = resultHealthState(a, t);
        return a.health.state === state ? a : {...a, health: {...a.health, state}};
      });
      if (agents.some((a, i) => a !== current.agents[i])) current = {...current, agents};
      return current;
    }
    const st = await loadState(), detected = new Set(await installedAgents().catch(() => TRACKED_AGENTS)), active = [];
    for (const a of TRACKED_AGENTS) if (detected.has(a) || await hasLocalFootprint(home, a)) active.push(a);
    const agents = await Promise.all(active.map(a => providers[a](t, force, st)));
    lastFetchAt = t; current = {enabled: true, updatedAt: t, warnAt, agents};
    await saveState().catch(() => {}); return current;
  }
  const get = ({refresh = false} = {}) => inflight ? (refresh ? inflight.then(() => get({refresh: true})) : inflight) : (inflight = refreshAll(refresh).finally(() => { inflight = null; }));
  const status = () => !enabled ? [] : current.agents.filter(a => a.available).map(a => {
    const t = now(), ws = applyWindowResets(a.windows, t, warnAt), top = [...ws].sort((x, y) => y.usedPercent - x.usedPercent)[0] || null;
    return {agent: a.agent, level: worstLevel(ws), maxPercent: top?.usedPercent ?? 0, topWindow: top ? {id: top.id, label: top.label, group: top.group || null, usedPercent: top.usedPercent, resetsAt: top.resetsAt} : null, stale: a.stale, health: {state: resultHealthState(a, t)}};
  });
  return {get, status, start() { if (enabled && !timer) { get().catch(() => {}); timer = setInterval(() => { get({refresh: true}).catch(() => {}); }, every); timer.unref(); } }, stop() { if (timer) { clearInterval(timer); timer = null; } }};
}
