export const REGISTRY_KEY: 'homebase.fleet.registry.v1';
export const SNAPSHOT_KEY: 'homebase.fleet.snapshots.v1';
export const REGISTRY_EXPORT_FORMAT: 'homebase.fleet.registry';
export const REGISTRY_EXPORT_VERSION: 1;
export const POLL_MS: 10000;
export const TIMEOUT_MS: 5000;
export const STALE_MS: 60000;
export const CANT_REACH_HINT: string;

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

export type PairingPayload = {
  protocol: 1;
  address: string;
  endpoint: string;
  hostId: string;
  displayName: string;
};

export type RegistryExport = {
  format: 'homebase.fleet.registry';
  version: 1;
  exportedAt: string;
  preferredOrigin: string | null;
  machines: Machine[];
};

export type ImportConflict = {
  address: string;
  existingHostId: string;
  importedHostId: string;
  displayName: string;
};

export type ImportEndpointChange = {
  from: string;
  to: string;
  machine: Machine;
};

export type ImportPlan = {
  preferredOrigin: string | null;
  added: Machine[];
  endpointChanges: ImportEndpointChange[];
  unchanged: Machine[];
  selfEntries: Machine[];
  conflicts: ImportConflict[];
  invalid: number;
};

type StorageReader = {getItem(key: string): string | null};
type StorageWriter = {setItem(key: string, value: string): void};

type PollResult = {ok: true; status: 200; body: unknown} | {ok: false; status?: number};
type Classification =
  | {state: 'online'; data: SummaryData; newHostId?: never; newDisplayName?: never}
  | {state: 'identity-changed'; data?: never; newHostId: string; newDisplayName: string | null}
  | {state: 'cant-reach' | 'not-authorized' | 'not-compatible'; data?: never; newHostId?: never; newDisplayName?: never};

export function isHostId(value: unknown): value is string;
export function isDisplayName(value: unknown): value is string;
export function normalizeAddress(input: unknown): string | null;
export function tailnetSuffix(hostname: unknown): string | null;
export function validateFleetAddress(
  input: unknown,
  pageHostname?: string | null,
  defaultPort?: string | number | null,
): {ok: true; address: string} | {ok: false; error: string};
export function parseAllowOriginHash(
  hash: unknown,
  pageHostname?: string | null,
): {ok: true; origin: string; label: string} | {ok: false; error: string} | null;
export function buildAllowLink(targetAddress: string, myOrigin: string): string;
export function parsePairingInput(
  raw: unknown,
): {ok: true; pairing: PairingPayload} | {ok: false; error: string} | null;
export function loadRegistry(storage: StorageReader): Machine[];
export function saveRegistry(storage: StorageWriter, machines: readonly Machine[]): void;
export function addMachine(machines: readonly Machine[], machine: Machine): Machine[];
export function removeMachine(machines: readonly Machine[], address: string): Machine[];
export function renameMachine(machines: readonly Machine[], address: string, label: string | null): Machine[];
export function trustMachine(
  machines: readonly Machine[],
  address: string,
  newHostId: string,
  newDisplayName?: string | null,
  selfHostId?: string | null,
): {ok: true; machines: Machine[]} | {ok: false; error: string};
export function updateMachineEndpoint(
  machines: readonly Machine[],
  hostId: string,
  newAddress: string,
  newDisplayName?: string | null,
): {ok: true; machines: Machine[]} | {ok: false; error: string};
export function exportRegistry(
  machines: readonly Machine[],
  options?: {
    preferredOrigin?: string | null;
    self?: {address: string; hostId: string; displayName: string; addedAt?: number} | null;
    exportedAt?: string;
  },
): RegistryExport;
export function planRegistryImport(
  rawText: string,
  currentMachines: readonly Machine[],
  options?: {selfAddress?: string | null; selfHostId?: string | null; pageHostname?: string | null},
): {ok: true; plan: ImportPlan} | {ok: false; error: string};
export function applyRegistryImport(
  currentMachines: readonly Machine[],
  plan: ImportPlan,
  options?: {includeEndpointChanges?: boolean},
): Machine[];
export function classify(result: PollResult, saved: Machine | null): Classification;
export function loadSnapshots(storage: StorageReader): Record<string, Snapshot>;
export function saveSnapshot(storage: StorageReader & StorageWriter, hostId: string, values: Snapshot): void;
export function clearSnapshot(storage: StorageReader & StorageWriter, hostId: string): void;
export function isStale(at: number, now: number): boolean;
export function diskLevel(percent: number | null): 'ok' | 'warn' | 'critical';
