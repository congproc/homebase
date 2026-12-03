import {CANT_REACH_HINT, isDisplayName, isHostId, TIMEOUT_MS} from './state.mjs';
import type {classify, Machine} from './state.mjs';

export type PollResult = Parameters<typeof classify>[0];
export type Failure = {state: 'cant-reach' | 'not-authorized' | 'not-compatible'; status?: number};
export type Identity = Pick<Machine, 'hostId' | 'displayName'>;

export type DiscoveryCandidate = {
  name: string;
  dnsName: string;
  os: string;
  online: boolean;
  addresses: string[];
};

export type DiscoveryResponse = {
  enabled: boolean;
  available: boolean;
  tailnet: string | null;
  candidates: DiscoveryCandidate[];
  error?: string;
};

export type CandidateProbeResult =
  | {candidate: DiscoveryCandidate; state: 'verified'; address: string; identity: Identity}
  | {candidate: DiscoveryCandidate; state: 'not-authorized' | 'not-compatible'; address: string; status?: number}
  | {candidate: DiscoveryCandidate; state: 'cant-reach' | 'offline'};

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): {signal: AbortSignal; cleanup: () => void} {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, {once: true});
  }
  return {
    signal: controller.signal,
    cleanup() {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

export async function fetchResult(
  endpoint: 'identity' | 'summary',
  address: string | null,
  signal?: AbortSignal,
): Promise<PollResult> {
  const path = `/api/v1/${endpoint}`;
  const {signal: combined, cleanup} = combineSignal(signal, TIMEOUT_MS);
  try {
    const response = await fetch(address === null ? path : `https://${address}${path}`, {
      ...(address === null ? {} : {mode: 'cors', credentials: 'omit'}),
      cache: 'no-store',
      signal: combined,
    });
    if (response.status !== 200) return {ok: false, status: response.status};
    return {ok: true, status: 200, body: await response.json()};
  } catch (error) {
    return error instanceof SyntaxError ? {ok: true, status: 200, body: null} : {ok: false};
  } finally {
    cleanup();
  }
}

export async function lookupIdentity(
  address: string | null,
  signal?: AbortSignal,
): Promise<{state: 'verified'; identity: Identity} | Failure> {
  const result = await fetchResult('identity', address, signal);
  if (result.ok && result.body && typeof result.body === 'object' &&
      'hostId' in result.body && isHostId(result.body.hostId) &&
      'displayName' in result.body && isDisplayName(result.body.displayName)) {
    const {hostId, displayName} = result.body;
    return {state: 'verified', identity: {hostId, displayName}};
  }
  if (result.status === undefined) return {state: 'cant-reach'};
  if (result.status === 403) return {state: 'not-authorized'};
  return {state: 'not-compatible', status: result.status};
}

export async function fetchDiscovery(
  refresh = false,
  signal?: AbortSignal,
): Promise<{ok: true; data: DiscoveryResponse} | {ok: false; error: string}> {
  const path = refresh ? '/api/v1/discovery?refresh=1' : '/api/v1/discovery';
  const {signal: combined, cleanup} = combineSignal(signal, 8000);
  try {
    const response = await fetch(path, {cache: 'no-store', signal: combined});
    if (response.status === 403) return {ok: false, error: 'You do not have permission to discover peers on this host.'};
    if (!response.ok) return {ok: false, error: `Discovery unavailable (HTTP ${response.status}).`};
    const body = await response.json();
    const data = body?.data;
    if (!data || typeof data !== 'object' || !Array.isArray(data.candidates)) {
      return {ok: false, error: 'Unexpected discovery response.'};
    }
    return {ok: true, data: data as DiscoveryResponse};
  } catch {
    return {ok: false, error: 'Could not query tailnet discovery on this host.'};
  } finally {
    cleanup();
  }
}

export async function probeCandidate(
  candidate: DiscoveryCandidate,
  signal?: AbortSignal,
): Promise<CandidateProbeResult> {
  if (!candidate.online) return {candidate, state: 'offline'};
  let fallback: CandidateProbeResult = {candidate, state: 'cant-reach'};
  for (const address of candidate.addresses) {
    if (signal?.aborted) return fallback;
    const result = await lookupIdentity(address, signal);
    if (result.state === 'verified') return {candidate, state: 'verified', address, identity: result.identity};
    if (result.state === 'not-authorized') return {candidate, state: 'not-authorized', address};
    if (result.state === 'not-compatible') fallback = {candidate, state: 'not-compatible', address, status: result.status};
  }
  return fallback;
}

export async function probeCandidatesBounded(
  candidates: readonly DiscoveryCandidate[],
  {
    concurrency = 3,
    signal,
    onResult,
  }: {
    concurrency?: number;
    signal?: AbortSignal;
    onResult: (result: CandidateProbeResult) => void;
  },
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), candidates.length);
  await Promise.all(Array.from({length: workerCount}, async () => {
    while (cursor < candidates.length && !signal?.aborted) {
      const current = candidates[cursor++];
      const result = await probeCandidate(current, signal);
      if (signal?.aborted) return;
      onResult(result);
    }
  }));
}

export type FleetOriginsResponse = {
  origins: string[];
  endpoint: string | null;
  pairingUrl: string | null;
};

export async function fetchFleetOrigins(
  signal?: AbortSignal,
): Promise<{ok: true; data: FleetOriginsResponse} | {ok: false; error: string; forbidden?: boolean}> {
  const {signal: combined, cleanup} = combineSignal(signal, 6000);
  try {
    const response = await fetch('/api/v1/fleet/origins', {cache: 'no-store', signal: combined});
    if (response.status === 403) {
      return {ok: false, forbidden: true, error: 'Only the owner of this machine can manage allowed fleet origins.'};
    }
    if (!response.ok) return {ok: false, error: `Could not load fleet origins (HTTP ${response.status}).`};
    const body = await response.json();
    const data = body?.data;
    if (!data || !Array.isArray(data.origins)) return {ok: false, error: 'Unexpected response from host.'};
    return {ok: true, data: data as FleetOriginsResponse};
  } catch {
    return {ok: false, error: 'Could not reach this host.'};
  } finally {
    cleanup();
  }
}

export async function mutateFleetOrigin(
  action: 'add' | 'remove',
  origin: string,
  signal?: AbortSignal,
): Promise<{ok: true; data: FleetOriginsResponse} | {ok: false; error: string}> {
  const {signal: combined, cleanup} = combineSignal(signal, 8000);
  try {
    const statusRes = await fetch('/api/v1/status', {cache: 'no-store', signal: combined});
    if (statusRes.status === 403) return {ok: false, error: 'Only the owner of this machine can allow fleet origins.'};
    if (!statusRes.ok) return {ok: false, error: `Could not verify host session (HTTP ${statusRes.status}).`};
    const statusBody = await statusRes.json();
    const hostId = statusBody?.hostId;
    const token = statusBody?.data?.token;
    if (typeof hostId !== 'string' || typeof token !== 'string') {
      return {ok: false, error: 'Host session token unavailable.'};
    }

    const response = await fetch('/api/v1/fleet/origins', {
      method: 'POST',
      cache: 'no-store',
      signal: combined,
      headers: {
        'Content-Type': 'application/json',
        'X-Server-Token': token,
        'X-Homebase-Host': hostId,
      },
      body: JSON.stringify({action, origin}),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const msg = body?.error?.message || `Request failed (HTTP ${response.status}).`;
      return {ok: false, error: msg};
    }
    const data = body?.data;
    if (!data || !Array.isArray(data.origins)) return {ok: false, error: 'Unexpected response from host.'};
    return {ok: true, data: data as FleetOriginsResponse};
  } catch {
    return {ok: false, error: 'Could not update allowed origins on this host.'};
  } finally {
    cleanup();
  }
}

export function failureNote({state, status}: Failure): string {
  if (state === 'cant-reach') return CANT_REACH_HINT;
  if (state === 'not-authorized') {
    return 'Your Tailscale login has no role on this machine. Add it to access.roles in its config.';
  }
  if (status === 404) {
    return 'This machine’s Homebase is too old for the fleet page. Update it to 2.1 or later.';
  }
  return `It answered with HTTP ${status}. Open its dashboard to check it.`;
}
