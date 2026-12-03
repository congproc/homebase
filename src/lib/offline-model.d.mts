export const DEFAULT_BUDGET_BYTES: number;
export const MAX_BUDGET_BYTES: number;
export const MIN_BUDGET_BYTES: number;

export type RollupTier = '1m' | '15m' | '1h' | '1d';

export type RetentionSettings = {
  budgetBytes: number;
  snapshotTtlHours: number;
  keep1mHours: number;
  keep15mDays: number;
  keep1hDays: number;
  keep1dDays: number;
};

export type StatAggregate = {min: number; max: number; sum: number; count: number};

export type RollupRecord = {
  hostId: string;
  tier: RollupTier;
  bucket: number;
  updatedAt: number;
  cpu: StatAggregate | null;
  memory: StatAggregate | null;
  disk: StatAggregate | null;
  power: StatAggregate | null;
  aiPeak: number | null;
  energyWh: number | null;
  bytes: number;
};

export type MetricSample = {
  at: number;
  cpu?: number | null;
  memory?: number | null;
  disk?: number | null;
  power?: number | null;
  aiPeak?: number | null;
  energyWh?: number | null;
};

export const BUCKET_MS: Readonly<Record<RollupTier, number>>;
export const DEFAULT_RETENTION: Readonly<RetentionSettings>;

export function measureBytes(value: unknown): number;
export function normalizeRetention(raw?: Partial<RetentionSettings>): RetentionSettings;
export function isSnapshotExpired(record: {expiresAt?: number; updatedAt?: number} | null | undefined, now?: number): boolean;
export function sanitizeDashboardSnapshot(raw: unknown): Record<string, unknown> | null;
export function statMean(stat: StatAggregate | null): number | null;
export function bucketStart(at: number, tier: RollupTier): number;
export function mergeRollupSample(
  existing: RollupRecord | null | undefined,
  hostId: string,
  tier: RollupTier,
  sample: MetricSample,
): RollupRecord;
export function rollupCutoffs(now: number, retention?: Partial<RetentionSettings>): Record<RollupTier, number>;
export function pruneRollupsForBudget(
  rollups: readonly RollupRecord[],
  options?: {
    now?: number;
    retention?: Partial<RetentionSettings>;
    assetBytes?: number;
    snapshotBytes?: number;
  },
): {kept: RollupRecord[]; dropped: RollupRecord[]; rollupBytes: number};
