import {
  bucketStart, DEFAULT_RETENTION, isSnapshotExpired, measureBytes, mergeRollupSample,
  normalizeRetention, pruneRollupsForBudget, sanitizeDashboardSnapshot,
} from './offline-model.mjs';
import type {MetricSample, RetentionSettings, RollupRecord, RollupTier} from './offline-model.mjs';
import {isServiceWorkerActive, measureAssetCacheBytes} from './pwa';

const DB_NAME = 'homebase.offline.v1';
const DB_VERSION = 1;
const SNAPSHOTS = 'snapshots';
const ROLLUPS = 'rollups';
const META = 'meta';
const TIERS: readonly RollupTier[] = ['1m', '15m', '1h', '1d'];
const PRUNE_INTERVAL_MS = 60_000;

export type StoredSnapshot = {
  hostId: string;
  kind: 'dashboard' | 'fleet';
  updatedAt: number;
  expiresAt: number;
  bytes: number;
  data: Record<string, unknown>;
};

export type OfflineStats = {
  available: boolean;
  swActive: boolean;
  assetBytes: number;
  snapshotBytes: number;
  rollupBytes: number;
  totalBytes: number;
  budgetBytes: number;
  hostCount: number;
  rollupCount: number;
  settings: RetentionSettings;
};

let dbPromise: Promise<IDBDatabase | null> | null = null;
let lastPruneAt = 0;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SNAPSHOTS)) {
          db.createObjectStore(SNAPSHOTS, {keyPath: 'hostId'});
        }
        if (!db.objectStoreNames.contains(ROLLUPS)) {
          const store = db.createObjectStore(ROLLUPS, {keyPath: ['hostId', 'tier', 'bucket']});
          store.createIndex('byHost', 'hostId', {unique: false});
        }
        if (!db.objectStoreNames.contains(META)) {
          db.createObjectStore(META, {keyPath: 'key'});
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

export async function getRetentionSettings(): Promise<RetentionSettings> {
  const db = await openDb();
  if (!db) return {...DEFAULT_RETENTION};
  try {
    const tx = db.transaction(META, 'readonly');
    const row = await idbReq(tx.objectStore(META).get('retention')) as {key: string; value?: Partial<RetentionSettings>} | undefined;
    return normalizeRetention(row?.value);
  } catch {
    return {...DEFAULT_RETENTION};
  }
}

export async function saveRetentionSettings(partial: Partial<RetentionSettings>): Promise<RetentionSettings> {
  const settings = normalizeRetention(partial);
  const db = await openDb();
  if (!db) return settings;
  try {
    const tx = db.transaction(META, 'readwrite');
    tx.objectStore(META).put({key: 'retention', value: settings});
    await txDone(tx);
    await pruneStorage({force: true, settings});
  } catch { /* ignore storage errors */ }
  return settings;
}

export async function saveDashboardSnapshot(hostId: string, rawStatus: unknown): Promise<void> {
  const clean = sanitizeDashboardSnapshot(rawStatus);
  if (!clean || !hostId) return;
  const db = await openDb();
  if (!db) return;
  try {
    const settings = await getRetentionSettings();
    const now = Date.now();
    const record: StoredSnapshot = {
      hostId,
      kind: 'dashboard',
      updatedAt: now,
      expiresAt: now + settings.snapshotTtlHours * 3600_000,
      bytes: 0,
      data: clean,
    };
    record.bytes = measureBytes(record);
    const tx = db.transaction(SNAPSHOTS, 'readwrite');
    tx.objectStore(SNAPSHOTS).put(record);
    await txDone(tx);
  } catch { /* ignore quota or private mode errors */ }
}

export async function loadDashboardSnapshot<T>(hostId: string): Promise<{data: T; updatedAt: number} | null> {
  if (!hostId) return null;
  const db = await openDb();
  if (!db) return null;
  try {
    const tx = db.transaction(SNAPSHOTS, 'readwrite');
    const store = tx.objectStore(SNAPSHOTS);
    const row = await idbReq(store.get(hostId)) as StoredSnapshot | undefined;
    if (!row || row.kind !== 'dashboard') return null;
    if (isSnapshotExpired(row, Date.now())) {
      store.delete(hostId);
      await txDone(tx);
      return null;
    }
    return {data: row.data as T, updatedAt: row.updatedAt};
  } catch {
    return null;
  }
}

export async function recordMetricSample(hostId: string, sample: MetricSample): Promise<void> {
  if (!hostId || !Number.isFinite(sample.at)) return;
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(ROLLUPS, 'readwrite');
    const store = tx.objectStore(ROLLUPS);
    for (const tier of TIERS) {
      const bucket = bucketStart(sample.at, tier);
      const existing = await idbReq(store.get([hostId, tier, bucket])) as RollupRecord | undefined;
      const merged = mergeRollupSample(existing, hostId, tier, sample);
      store.put(merged);
    }
    await txDone(tx);
    await pruneStorage({force: false});
  } catch { /* ignore */ }
}

export async function pruneStorage({force = false, settings}: {force?: boolean; settings?: RetentionSettings} = {}): Promise<void> {
  const now = Date.now();
  if (!force && now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;

  const db = await openDb();
  if (!db) return;
  try {
    const retention = settings ?? await getRetentionSettings();
    const assetBytes = await measureAssetCacheBytes();

    const readTx = db.transaction([SNAPSHOTS, ROLLUPS], 'readonly');
    const [snapshots, rollups] = await Promise.all([
      idbReq(readTx.objectStore(SNAPSHOTS).getAll()) as Promise<StoredSnapshot[]>,
      idbReq(readTx.objectStore(ROLLUPS).getAll()) as Promise<RollupRecord[]>,
    ]);

    const expiredSnapshots = snapshots.filter(s => isSnapshotExpired(s, now));
    const snapshotBytes = snapshots
      .filter(s => !isSnapshotExpired(s, now))
      .reduce((sum, s) => sum + (Number.isFinite(s.bytes) ? s.bytes : measureBytes(s)), 0);

    const {dropped} = pruneRollupsForBudget(rollups, {now, retention, assetBytes, snapshotBytes});
    if (expiredSnapshots.length === 0 && dropped.length === 0) return;

    const writeTx = db.transaction([SNAPSHOTS, ROLLUPS], 'readwrite');
    const snapStore = writeTx.objectStore(SNAPSHOTS);
    const rollupStore = writeTx.objectStore(ROLLUPS);
    for (const snap of expiredSnapshots) snapStore.delete(snap.hostId);
    for (const item of dropped) rollupStore.delete([item.hostId, item.tier, item.bucket]);
    await txDone(writeTx);
  } catch { /* ignore */ }
}

export async function purgeHostCache(hostId: string): Promise<void> {
  if (!hostId) return;
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction([SNAPSHOTS, ROLLUPS], 'readwrite');
    tx.objectStore(SNAPSHOTS).delete(hostId);
    const idx = tx.objectStore(ROLLUPS).index('byHost');
    const keys = await idbReq(idx.getAllKeys(hostId));
    const store = tx.objectStore(ROLLUPS);
    for (const key of keys) store.delete(key);
    await txDone(tx);
  } catch { /* ignore */ }
}

export async function clearOfflineHistory(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(ROLLUPS, 'readwrite');
    tx.objectStore(ROLLUPS).clear();
    await txDone(tx);
  } catch { /* ignore */ }
}

export async function clearAllOfflineData(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction([SNAPSHOTS, ROLLUPS], 'readwrite');
    tx.objectStore(SNAPSHOTS).clear();
    tx.objectStore(ROLLUPS).clear();
    await txDone(tx);
  } catch { /* ignore */ }
}

export async function getOfflineStats(): Promise<OfflineStats> {
  const [settings, assetBytes, swActive, db] = await Promise.all([
    getRetentionSettings(),
    measureAssetCacheBytes(),
    isServiceWorkerActive(),
    openDb(),
  ]);
  if (!db) {
    return {
      available: false,
      swActive,
      assetBytes,
      snapshotBytes: 0,
      rollupBytes: 0,
      totalBytes: assetBytes,
      budgetBytes: settings.budgetBytes,
      hostCount: 0,
      rollupCount: 0,
      settings,
    };
  }
  try {
    const tx = db.transaction([SNAPSHOTS, ROLLUPS], 'readonly');
    const [snapshots, rollups] = await Promise.all([
      idbReq(tx.objectStore(SNAPSHOTS).getAll()) as Promise<StoredSnapshot[]>,
      idbReq(tx.objectStore(ROLLUPS).getAll()) as Promise<RollupRecord[]>,
    ]);
    const now = Date.now();
    const validSnaps = snapshots.filter(s => !isSnapshotExpired(s, now));
    const snapshotBytes = validSnaps.reduce((sum, s) => sum + (Number.isFinite(s.bytes) ? s.bytes : measureBytes(s)), 0);
    const rollupBytes = rollups.reduce((sum, r) => sum + (Number.isFinite(r.bytes) ? r.bytes : measureBytes(r)), 0);
    const hosts = new Set([...validSnaps.map(s => s.hostId), ...rollups.map(r => r.hostId)]);
    return {
      available: true,
      swActive,
      assetBytes,
      snapshotBytes,
      rollupBytes,
      totalBytes: assetBytes + snapshotBytes + rollupBytes,
      budgetBytes: settings.budgetBytes,
      hostCount: hosts.size,
      rollupCount: rollups.length,
      settings,
    };
  } catch {
    return {
      available: false,
      swActive,
      assetBytes,
      snapshotBytes: 0,
      rollupBytes: 0,
      totalBytes: assetBytes,
      budgetBytes: settings.budgetBytes,
      hostCount: 0,
      rollupCount: 0,
      settings,
    };
  }
}
