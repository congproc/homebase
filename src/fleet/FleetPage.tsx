import {useCallback, useEffect, useState} from 'react';
import type {FormEvent} from 'react';
import {
  addMachine, CANT_REACH_HINT, classify, clearSnapshot, diskLevel, isDisplayName, isHostId,
  isStale, loadRegistry, loadSnapshots, normalizeAddress, POLL_MS, removeMachine, renameMachine,
  saveRegistry, saveSnapshot, STALE_MS, TIMEOUT_MS,
} from './state.mjs';
import type {Machine, Snapshot} from './state.mjs';

const SELF_KEY = 'homebase.fleet.self.v1';
const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
};
const clock = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});

type PollResult = Parameters<typeof classify>[0];
type Failure = {state: 'cant-reach' | 'not-authorized' | 'not-compatible'; status?: number};
type CardStatus = {state: 'connecting' | 'online'} | Failure | {state: 'identity-changed'; newHostId: string};
type Identity = Pick<Machine, 'hostId' | 'displayName'>;

const statusLabel = {
  connecting: 'connecting',
  online: 'online',
  'cant-reach': "can't reach",
  'not-authorized': 'not authorized',
  'not-compatible': 'not compatible',
  'identity-changed': 'identity changed',
  stale: 'stale',
};

function loadSelfHostId(): string | null {
  try {
    const pin = JSON.parse(storage.getItem(SELF_KEY) ?? 'null');
    return isHostId(pin?.hostId) ? pin.hostId : null;
  } catch {
    return null;
  }
}

async function fetchResult(endpoint: 'identity' | 'summary', address: string | null): Promise<PollResult> {
  const path = `/api/v1/${endpoint}`;
  try {
    const response = await fetch(address === null ? path : `https://${address}${path}`, {
      ...(address === null ? {} : {mode: 'cors', credentials: 'omit'}),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 200) return {ok: false, status: response.status};
    return {ok: true, status: 200, body: await response.json()};
  } catch (error) {
    return error instanceof SyntaxError ? {ok: true, status: 200, body: null} : {ok: false};
  }
}

async function lookupIdentity(address: string | null): Promise<{state: 'verified'; identity: Identity} | Failure> {
  const result = await fetchResult('identity', address);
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

function statusText(status: CardStatus) {
  return status.state === 'not-compatible' && status.status !== undefined
    ? `${statusLabel[status.state]} (HTTP ${status.status})`
    : statusLabel[status.state];
}

function Metrics({snapshot, dimmed}: {snapshot: Snapshot; dimmed: boolean}) {
  const disk = diskLevel(snapshot.disk);
  return <div className={dimmed ? 'metrics dimmed' : 'metrics'}>
    <span>CPU {Math.round(snapshot.cpu)}%</span><span aria-hidden="true">·</span>
    <span>Mem {Math.round(snapshot.memory)}%</span><span aria-hidden="true">·</span>
    <span className={`disk-${disk}`}>
      Disk {snapshot.disk === null ? '—' : `${Math.round(snapshot.disk)}%`}
      {disk !== 'ok' && <span role="img" aria-label={disk === 'critical' ? 'Critical disk space' : 'Low disk space'}> ⚠</span>}
    </span>
  </div>;
}

type CardProps = {
  address: string | null;
  hostId: string | null;
  label: string;
  refresh: number;
  onPinSelf?: (hostId: string) => void;
  onTrust: (hostId: string) => void;
  onRename?: (label: string | null) => void;
  onRemove?: () => void;
};

function FleetCard({address, hostId, label, refresh, onPinSelf, onTrust, onRename, onRemove}: CardProps) {
  const [status, setStatus] = useState<CardStatus>({state: 'connecting'});
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => {
    const snapshots = loadSnapshots(storage);
    const stored = hostId && Object.hasOwn(snapshots, hostId) ? snapshots[hostId] : null;
    return stored && Number.isFinite(new Date(stored.at).getTime()) ? stored : null;
  });
  const [now, setNow] = useState(Date.now);
  const [editLabel, setEditLabel] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    let timer: number | undefined;
    let requestId = 0;
    const saved: Machine | null = hostId === null
      ? null
      : {address: address ?? location.host, hostId, displayName: '', label: null, addedAt: 0};

    async function poll() {
      const request = ++requestId;
      setNow(Date.now());
      if (saved === null) {
        const result = await lookupIdentity(null);
        if (request !== requestId) return;
        if (result.state === 'verified') onPinSelf?.(result.identity.hostId);
        else setStatus(result);
        return;
      }

      const result = await fetchResult('summary', address);
      if (request !== requestId) return;
      const reading = classify(result, saved);
      if (reading.state === 'online') {
        const {cpu, memory, disk} = reading.data;
        const at = Date.now();
        const values = {
          cpu: cpu.percent,
          memory: memory.percent,
          disk: disk && Number.isFinite(disk.percent) ? disk.percent : null,
          at,
        };
        saveSnapshot(storage, saved.hostId, values);
        setSnapshot(values);
        setNow(at);
      }
      setStatus(reading.state === 'not-compatible' ? {...reading, status: result.status} : reading);
    }

    function syncVisibility() {
      window.clearInterval(timer);
      if (document.visibilityState === 'visible') {
        void poll();
        timer = window.setInterval(poll, POLL_MS);
      } else {
        requestId++;
      }
    }

    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      requestId++;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [address, hostId, onPinSelf, refresh]);

  useEffect(() => {
    if (!snapshot || isStale(snapshot.at, now)) return;
    const remaining = snapshot.at + STALE_MS + 1 - Date.now();
    if (remaining > 2_147_483_647) return;
    const timer = window.setTimeout(() => setNow(Date.now()), remaining);
    return () => window.clearTimeout(timer);
  }, [snapshot, now]);

  const stale = snapshot !== null && isStale(snapshot.at, now);
  const showStaleState = stale && (status.state === 'online' || status.state === 'connecting');
  const showSnapshot = snapshot !== null && status.state !== 'identity-changed';
  const dimmed = stale || status.state !== 'online';
  return <article className="fleet-card">
    <a className="card-dashboard" href={address === null ? '/' : `https://${address}/`}>
      <div className="card-heading">
        <h2>{label}</h2>
        <span className="card-state" data-state={showStaleState ? 'stale' : status.state}>
          <span className="state-dot" aria-hidden="true" />
          {showStaleState ? statusLabel.stale : statusText(status)}
        </span>
      </div>
      {showSnapshot && <>
        <Metrics snapshot={snapshot} dimmed={dimmed} />
        {dimmed && <p className="last-seen">last seen {clock.format(snapshot.at)}</p>}
      </>}
      {status.state === 'cant-reach' && <p className="card-note">{CANT_REACH_HINT}</p>}
    </a>
    {status.state === 'identity-changed' && <div className="identity-change">
      <p>Host ID <code>{hostId?.slice(0, 8)}</code> → <code>{status.newHostId.slice(0, 8)}</code></p>
      <button className="button" onClick={() => onTrust(status.newHostId)}>Trust the new one</button>
    </div>}
    {onRename && <div className="card-actions">
      {editLabel === null
        ? <button className="text-button" aria-label={`Rename ${label}`} onClick={() => setEditLabel(label)}>Rename</button>
        : <form className="rename-form" onSubmit={event => {
          event.preventDefault();
          onRename(editLabel.trim() || null);
          setEditLabel(null);
        }}>
          <input aria-label="Local label" value={editLabel} onChange={event => setEditLabel(event.target.value)} />
          <button className="button">Save</button>
          <button className="text-button" type="button" onClick={() => setEditLabel(null)}>Cancel</button>
        </form>}
      {onRemove && (confirmRemove
        ? <div className="remove-confirmation" role="group" aria-label={`Remove ${label}?`}>
          <p>Remove {label}?</p>
          <button className="button" aria-label={`Remove ${label} (confirm)`} onClick={onRemove}>Remove</button>
          <button className="text-button" aria-label={`Cancel removal of ${label}`} autoFocus
            onClick={() => setConfirmRemove(false)}>Cancel</button>
        </div>
        : <button className="text-button" aria-label={`Remove ${label}`}
          onClick={() => setConfirmRemove(true)}>Remove</button>)}
    </div>}
  </article>;
}

function AddMachineForm({onSave, onClose}: {onSave: (machine: Machine) => void; onClose: () => void}) {
  const [input, setInput] = useState('');
  const [checking, setChecking] = useState(false);
  const [verified, setVerified] = useState<(Identity & {address: string}) | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [error, setError] = useState('');

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking) return;
    setError('');
    setFailure(null);
    setVerified(null);
    const address = normalizeAddress(input.trim());
    if (!address) {
      setError('Enter a tailnet address with its port.');
      return;
    }
    setChecking(true);
    const result = await lookupIdentity(address);
    setChecking(false);
    if (result.state === 'verified') setVerified({address, ...result.identity});
    else setFailure(result);
  }

  function save() {
    if (!verified) return;
    try {
      onSave({...verified, label: null, addedAt: Date.now()});
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Unable to add machine');
    }
  }

  return <form className="add-form" onSubmit={verify}>
    <label htmlFor="fleet-address">Tailnet address</label>
    <input id="fleet-address" type="text" autoCapitalize="none" autoComplete="off" spellCheck={false}
      placeholder="machine.tailnet.ts.net:8443" value={input} disabled={checking} onChange={event => {
        setInput(event.target.value);
        setVerified(null);
        setFailure(null);
        setError('');
      }} />
    <div aria-live="polite">
      {verified && <p>{verified.displayName} · host ID <code>{verified.hostId.slice(0, 8)}</code></p>}
      {error && <p className="form-error">{error}</p>}
      {failure && <p className="form-error">{statusText(failure)}</p>}
      {failure?.state === 'cant-reach' && <>
        <p>{CANT_REACH_HINT}</p>
        <code className="origin-entry">{`"access": {"allowedOrigins": ["${location.origin}"]}`}</code>
      </>}
    </div>
    <div className="form-actions">
      {verified
        ? <button type="button" className="button primary" onClick={save}>Save</button>
        : <button className="button primary" disabled={checking || !input.trim()}>{checking ? 'Checking…' : 'Verify'}</button>}
      <button type="button" className="text-button" onClick={onClose}>Cancel</button>
    </div>
  </form>;
}

export function FleetPage() {
  const local = location.protocol === 'http:';
  const [selfHostId, setSelfHostId] = useState(loadSelfHostId);
  const [machines, setMachines] = useState(() => loadRegistry(storage));
  const [refresh, setRefresh] = useState(0);
  const [adding, setAdding] = useState(false);

  const pinSelf = useCallback((hostId: string) => {
    try {
      storage.setItem(SELF_KEY, JSON.stringify({hostId}));
    } catch {
      // Keep the pin for this session if storage is unavailable.
    }
    setSelfHostId(hostId);
  }, []);

  function updateRegistry(next: Machine[]) {
    saveRegistry(storage, next);
    setMachines(next);
  }

  return <main className="fleet">
    <header className="fleet-header">
      <h1>Homebase <span>·</span> Fleet</h1>
      <button className="button refresh" aria-label="Refresh fleet" onClick={() => setRefresh(value => value + 1)}>⟳</button>
    </header>
    {local && <p className="local-note">Open the fleet page through your tailnet address to see other machines.</p>}
    <div className="cards">
      <FleetCard key={selfHostId} address={null} hostId={selfHostId}
        label={local ? 'This machine' : location.hostname.split('.')[0]} refresh={refresh} onPinSelf={pinSelf}
        onTrust={hostId => {
          if (selfHostId !== null) clearSnapshot(storage, selfHostId);
          pinSelf(hostId);
        }} />
      {!local && machines.map(machine => <FleetCard key={JSON.stringify([machine.address, machine.hostId])}
        address={machine.address} hostId={machine.hostId} label={machine.label || machine.address.split(/[.:]/)[0]}
        refresh={refresh}
        onRename={label => updateRegistry(renameMachine(machines, machine.address, label))}
        onRemove={() => updateRegistry(removeMachine(machines, machine.address))}
        onTrust={hostId => {
          clearSnapshot(storage, machine.hostId);
          updateRegistry(machines.map(saved => saved.address === machine.address ? {...saved, hostId} : saved));
        }} />)}
    </div>
    {!local && (adding
      ? <AddMachineForm onClose={() => setAdding(false)} onSave={machine => {
        if (machine.address === normalizeAddress(location.host) || machine.hostId === selfHostId) throw new Error('Already added');
        updateRegistry(addMachine(machines, machine));
      }} />
      : <button className="button add-machine" onClick={() => setAdding(true)}>+ Add machine</button>)}
    <a className="dashboard-link" href="/">This machine's dashboard</a>
  </main>;
}
