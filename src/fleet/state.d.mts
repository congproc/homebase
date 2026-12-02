export const REGISTRY_KEY: 'homebase.fleet.registry.v1';
export const SNAPSHOT_KEY: 'homebase.fleet.snapshots.v1';
export const POLL_MS: 10000;
export const TIMEOUT_MS: 5000;
export const STALE_MS: 60000;
export const CANT_REACH_HINT: "Check it's online, running Homebase 2.0, and allows this page (access.allowedOrigins).";

export type Machine = {
  address: string;
  hostId: string;
  displayName: string;
  label: string | null;
  addedAt: number;
};

export type SummaryData = {
  displayName: string;
  uptime: number;
  cpu: {percent: number};
  memory: {percent: number; used: number; total: number};
  disk: {percent: number; used: number; total: number; mount: '/'} | null;
};

export type Snapshot = {cpu: number; memory: number; disk: number | null; at: number};

type StorageReader = {getItem(key: string): string | null};
type StorageWriter = {setItem(key: string, value: string): void};

type PollResult = {ok: true; status: 200; body: unknown} | {ok: false; status?: number};
type Classification =
  | {state: 'online'; data: SummaryData; newHostId?: never}
  | {state: 'identity-changed'; data?: never; newHostId: string}
  | {state: 'cant-reach' | 'not-authorized' | 'not-compatible'; data?: never; newHostId?: never};

export function isHostId(value: unknown): value is string;
export function isDisplayName(value: unknown): value is string;
export function normalizeAddress(input: unknown): string | null;
export function loadRegistry(storage: StorageReader): Machine[];
export function saveRegistry(storage: StorageWriter, machines: readonly Machine[]): void;
export function addMachine(machines: readonly Machine[], machine: Machine): Machine[];
export function removeMachine(machines: readonly Machine[], address: string): Machine[];
export function renameMachine(machines: readonly Machine[], address: string, label: string | null): Machine[];
export function classify(result: PollResult, saved: Machine | null): Classification;
export function loadSnapshots(storage: StorageReader): Record<string, Snapshot>;
export function saveSnapshot(storage: StorageReader & StorageWriter, hostId: string, values: Snapshot): void;
export function clearSnapshot(storage: StorageReader & StorageWriter, hostId: string): void;
export function isStale(at: number, now: number): boolean;
export function diskLevel(percent: number | null): 'ok' | 'warn' | 'critical';
