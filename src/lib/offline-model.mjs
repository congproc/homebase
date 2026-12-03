// Pure offline data sanitization, tiered metric rollups, expiration and <= 25 MB budget enforcement.
// Zero browser or Node runtime dependencies so every rule is unit-tested directly.

export const DEFAULT_BUDGET_BYTES = 25 * 1024 * 1024; // 25 MiB managed offline cache target
export const MAX_BUDGET_BYTES = 25 * 1024 * 1024;
export const MIN_BUDGET_BYTES = 1 * 1024 * 1024;

export const BUCKET_MS = Object.freeze({
  '1m': 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '1d': 24 * 60 * 60_000,
});

export const DEFAULT_RETENTION = Object.freeze({
  budgetBytes: DEFAULT_BUDGET_BYTES,
  snapshotTtlHours: 24,
  keep1mHours: 24,
  keep15mDays: 7,
  keep1hDays: 30,
  keep1dDays: 90,
});

const encoder = new TextEncoder();

export function measureBytes(value) {
  try {
    return encoder.encode(JSON.stringify(value)).byteLength;
  } catch {
    return 0;
  }
}

export function normalizeRetention(raw = {}) {
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  return {
    budgetBytes: num(raw.budgetBytes, DEFAULT_RETENTION.budgetBytes, MIN_BUDGET_BYTES, MAX_BUDGET_BYTES),
    snapshotTtlHours: num(raw.snapshotTtlHours, DEFAULT_RETENTION.snapshotTtlHours, 1, 168),
    keep1mHours: num(raw.keep1mHours, DEFAULT_RETENTION.keep1mHours, 1, 48),
    keep15mDays: num(raw.keep15mDays, DEFAULT_RETENTION.keep15mDays, 1, 14),
    keep1hDays: num(raw.keep1hDays, DEFAULT_RETENTION.keep1hDays, 1, 90),
    keep1dDays: num(raw.keep1dDays, DEFAULT_RETENTION.keep1dDays, 1, 365),
  };
}

export function isSnapshotExpired(record, now = Date.now()) {
  if (!record || typeof record !== 'object') return true;
  if (!Number.isFinite(record.expiresAt) || !Number.isFinite(record.updatedAt)) return true;
  return now > record.expiresAt;
}

// Strict allowlist sanitizer for dashboard /api/status snapshots.
// Explicitly strips tokens, passwords, credentials, process cmdlines, full logs, file trees, and raw events.
export function sanitizeDashboardSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at)) return null;

  const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const mem = raw.memory && typeof raw.memory === 'object'
    ? {used: num(raw.memory.used), total: num(raw.memory.total), percent: num(raw.memory.percent)}
    : {used: 0, total: 0, percent: 0};
  const disk = raw.disk && typeof raw.disk === 'object'
    ? {used: num(raw.disk.used), total: num(raw.disk.total), percent: num(raw.disk.percent)}
    : null;
  const sleep = raw.sleep && typeof raw.sleep === 'object'
    ? {
      awake: num(raw.sleep.awake),
      asleep: num(raw.sleep.asleep),
      bootAt: num(raw.sleep.bootAt),
      count: num(raw.sleep.count),
      periods: [],
    }
    : undefined;
  const network = raw.network && typeof raw.network === 'object'
    ? {
      at: num(raw.network.at) || at,
      cpu: num(raw.network.cpu),
      memory: num(raw.network.memory),
      rx: num(raw.network.rx),
      tx: num(raw.network.tx),
      download: num(raw.network.download),
      upload: num(raw.network.upload),
      ...(Number.isFinite(raw.network.gpu) ? {gpu: raw.network.gpu} : {}),
      ...(raw.network.vram === null || Number.isFinite(raw.network.vram) ? {vram: raw.network.vram} : {}),
      ...(raw.network.power === null || Number.isFinite(raw.network.power) ? {power: raw.network.power} : {}),
    }
    : {at, cpu: num(raw.cpu), memory: mem.percent, rx: 0, tx: 0, download: 0, upload: 0};

  // Retain at most 15 minutes of live history points (numeric fields only).
  const cutoff = at - 15 * 60_000;
  const history = Array.isArray(raw.history)
    ? raw.history
      .filter(p => p && typeof p === 'object' && Number.isFinite(p.at) && p.at >= cutoff)
      .slice(-180)
      .map(p => ({
        at: p.at,
        cpu: num(p.cpu),
        memory: num(p.memory),
        rx: num(p.rx),
        tx: num(p.tx),
        download: num(p.download),
        upload: num(p.upload),
        ...(Number.isFinite(p.gpu) ? {gpu: p.gpu} : {}),
        ...(p.vram === null || Number.isFinite(p.vram) ? {vram: p.vram} : {}),
        ...(p.power === null || Number.isFinite(p.power) ? {power: p.power} : {}),
      }))
    : [network];

  // Sanitized AI limits summary (array of provider summaries; no credentials/tokens/emails).
  const aiLimits = Array.isArray(raw.aiLimits)
    ? raw.aiLimits.slice(0, 12).map(a => ({
      agent: typeof a?.agent === 'string' ? a.agent.slice(0, 32) : 'unknown',
      maxPercent: Number.isFinite(a?.maxPercent) ? a.maxPercent : 0,
      level: typeof a?.level === 'string' ? a.level.slice(0, 16) : 'ok',
      worstLabel: typeof a?.worstLabel === 'string' ? a.worstLabel.slice(0, 40) : null,
      resetsAt: Number.isFinite(a?.resetsAt) ? a.resetsAt : null,
      status: typeof a?.status === 'string' ? a.status.slice(0, 16) : undefined,
    }))
    : undefined;

  // Sanitized energy summary (excludes Tapo host/email/password).
  const energy = raw.energy && typeof raw.energy === 'object'
    ? {
      configured: Boolean(raw.energy.configured),
      available: Boolean(raw.energy.available),
      watts: Number.isFinite(raw.energy.watts) ? raw.energy.watts : null,
      today: Number.isFinite(raw.energy.today) ? raw.energy.today : null,
      currency: typeof raw.energy.currency === 'string' ? raw.energy.currency.slice(0, 8) : '',
      pricePerKwh: Number.isFinite(raw.energy.pricePerKwh) ? raw.energy.pricePerKwh : null,
    }
    : {configured: false, available: false};

  // Sanitized space summary (mounts + percentages only, no scan trees).
  const space = Array.isArray(raw.space)
    ? raw.space.slice(0, 16).map(s => ({
      mount: typeof s?.mount === 'string' ? s.mount.slice(0, 64) : '/',
      percent: num(s?.percent),
      level: typeof s?.level === 'string' ? s.level.slice(0, 16) : 'ok',
      daysLeft: Number.isFinite(s?.daysLeft) ? s.daysLeft : null,
    }))
    : [];

  // Container & session names/states only (no logs, no terminal captures, no env vars).
  const containers = {
    available: Boolean(raw.containers?.available),
    items: Array.isArray(raw.containers?.items)
      ? raw.containers.items.slice(0, 64).map(c => ({
        ID: typeof c?.ID === 'string' ? c.ID.slice(0, 64) : '',
        Names: typeof c?.Names === 'string' ? c.Names.slice(0, 80) : '',
        Image: typeof c?.Image === 'string' ? c.Image.slice(0, 120) : '',
        State: typeof c?.State === 'string' ? c.State.slice(0, 24) : '',
        Status: typeof c?.Status === 'string' ? c.Status.slice(0, 64) : '',
      }))
      : [],
  };

  const sessions = {
    available: Boolean(raw.sessions?.available),
    items: Array.isArray(raw.sessions?.items)
      ? raw.sessions.items.slice(0, 32).map(s => ({
        name: typeof s?.name === 'string' ? s.name.slice(0, 64) : '',
        windows: num(s?.windows),
        attached: num(s?.attached),
        created: num(s?.created),
      }))
      : [],
  };

  return {
    at,
    hostname: typeof raw.hostname === 'string' ? raw.hostname.slice(0, 64) : 'host',
    platform: typeof raw.platform === 'string' ? raw.platform.slice(0, 80) : '',
    cpuModel: typeof raw.cpuModel === 'string' ? raw.cpuModel.slice(0, 96) : undefined,
    cores: num(raw.cores),
    cpu: num(raw.cpu),
    memory: mem,
    disk,
    uptime: num(raw.uptime),
    load: Array.isArray(raw.load) ? raw.load.slice(0, 3).map(num) : [0, 0, 0],
    ...(sleep ? {sleep} : {}),
    network,
    history,
    interfaces: [],
    containers,
    sessions,
    agents: Array.isArray(raw.agents)
      ? raw.agents.slice(0, 16).map(a => ({
        id: typeof a?.id === 'string' ? a.id.slice(0, 32) : '',
        name: typeof a?.name === 'string' ? a.name.slice(0, 48) : '',
        installed: Boolean(a?.installed),
        running: Boolean(a?.running),
        instances: [],
      }))
      : [],
    models: Array.isArray(raw.models)
      ? raw.models.slice(0, 16).map(m => ({
        name: typeof m?.name === 'string' ? m.name.slice(0, 80) : '',
        size: num(m?.size),
        size_vram: num(m?.size_vram),
      }))
      : [],
    ollamaOnline: Boolean(raw.ollamaOnline),
    processes: [],
    gpu: {available: Boolean(raw.gpu?.available), items: Array.isArray(raw.gpu?.items) ? raw.gpu.items.slice(0, 8) : []},
    disks: {available: Boolean(raw.disks?.available), items: []},
    energy,
    events: [],
    features: raw.features && typeof raw.features === 'object' ? raw.features : undefined,
    space,
    ...(aiLimits ? {aiLimits} : {}),
    version: typeof raw.version === 'string' ? raw.version.slice(0, 32) : '',
    updateAvailable: Boolean(raw.updateAvailable),
    alertsUnread: num(raw.alertsUnread),
    cached: true,
  };
}

function updateStat(prev, value) {
  if (!Number.isFinite(value)) return prev ?? null;
  if (!prev) return {min: value, max: value, sum: value, count: 1};
  return {
    min: Math.min(prev.min, value),
    max: Math.max(prev.max, value),
    sum: prev.sum + value,
    count: prev.count + 1,
  };
}

export function statMean(stat) {
  return stat && stat.count > 0 ? stat.sum / stat.count : null;
}

export function bucketStart(at, tier) {
  const step = BUCKET_MS[tier];
  if (!step) throw new Error(`Unknown rollup tier: ${tier}`);
  return Math.floor(at / step) * step;
}

export function mergeRollupSample(existing, hostId, tier, sample) {
  const at = Number(sample?.at);
  if (!Number.isFinite(at)) throw new Error('Sample requires finite timestamp');
  const bucket = bucketStart(at, tier);
  const base = existing && existing.hostId === hostId && existing.tier === tier && existing.bucket === bucket
    ? existing
    : {hostId, tier, bucket, updatedAt: at, cpu: null, memory: null, disk: null, power: null, aiPeak: null, energyWh: null};

  const next = {
    ...base,
    updatedAt: Math.max(base.updatedAt, at),
    cpu: updateStat(base.cpu, sample.cpu),
    memory: updateStat(base.memory, sample.memory),
    disk: updateStat(base.disk, sample.disk),
    power: updateStat(base.power, sample.power),
    aiPeak: Number.isFinite(sample.aiPeak)
      ? (base.aiPeak === null ? sample.aiPeak : Math.max(base.aiPeak, sample.aiPeak))
      : base.aiPeak,
    energyWh: Number.isFinite(sample.energyWh)
      ? (base.energyWh === null ? sample.energyWh : Math.max(base.energyWh, sample.energyWh))
      : base.energyWh,
  };
  next.bytes = measureBytes(next);
  return next;
}

export function rollupCutoffs(now, retention = DEFAULT_RETENTION) {
  const r = normalizeRetention(retention);
  return {
    '1m': now - r.keep1mHours * 3600_000,
    '15m': now - r.keep15mDays * 86_400_000,
    '1h': now - r.keep1hDays * 86_400_000,
    '1d': now - r.keep1dDays * 86_400_000,
  };
}

// Prunes expired rollups by retention window and then prunes oldest history first
// (1m -> 15m -> 1h -> 1d) until assetBytes + snapshotBytes + rollupBytes <= budgetBytes.
export function pruneRollupsForBudget(rollups, {
  now = Date.now(),
  retention = DEFAULT_RETENTION,
  assetBytes = 0,
  snapshotBytes = 0,
} = {}) {
  const r = normalizeRetention(retention);
  const cutoffs = rollupCutoffs(now, r);
  const dropped = [];
  const kept = [];

  for (const item of rollups) {
    const cutoff = cutoffs[item.tier];
    if (cutoff === undefined || item.bucket < cutoff) {
      dropped.push(item);
    } else {
      kept.push(item);
    }
  }

  let rollupBytes = kept.reduce((sum, item) => sum + (Number.isFinite(item.bytes) ? item.bytes : measureBytes(item)), 0);
  const tierPriority = {'1m': 0, '15m': 1, '1h': 2, '1d': 3};

  if (assetBytes + snapshotBytes + rollupBytes > r.budgetBytes) {
    kept.sort((a, b) =>
      (tierPriority[a.tier] ?? 9) - (tierPriority[b.tier] ?? 9)
      || a.bucket - b.bucket,
    );
    while (kept.length > 0 && assetBytes + snapshotBytes + rollupBytes > r.budgetBytes) {
      const oldest = kept.shift();
      rollupBytes -= Number.isFinite(oldest.bytes) ? oldest.bytes : measureBytes(oldest);
      dropped.push(oldest);
    }
  }

  return {kept, dropped, rollupBytes: Math.max(0, rollupBytes)};
}
