import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import type {FormEvent} from 'react';
import {LogoMark, useStatusFavicon} from '../components/brand';
import {ago, when} from './format.mjs';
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

type PollResult = Parameters<typeof classify>[0];
type Failure = {state: 'cant-reach' | 'not-authorized' | 'not-compatible'; status?: number};
type CardStatus = {state: 'connecting' | 'online'} | Failure | {state: 'identity-changed'; newHostId: string};
type Identity = Pick<Machine, 'hostId' | 'displayName'>;
type Level = 'ok' | 'warn' | 'critical';
type ReportedLevel = Level | 'pending';

const statusLabel = {
  connecting: 'Connecting',
  online: 'Online',
  'cant-reach': "Can’t reach",
  'not-authorized': 'No access',
  'not-compatible': 'Not compatible',
  'identity-changed': 'Identity changed',
  stale: 'Stale',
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

function failureNote({state, status}: Failure) {
  if (state === 'cant-reach') return CANT_REACH_HINT;
  if (state === 'not-authorized') {
    return 'Your Tailscale login has no role on this machine. Add it to access.roles in its config.';
  }
  if (status === 404) {
    return "This machine’s Homebase is too old for the fleet page. Update it to 2.1 or later.";
  }
  return `It answered with HTTP ${status}. Open its dashboard to check it.`;
}

function cardLevel(state: keyof typeof statusLabel, disk: Level): Level {
  if (state === 'online') return disk;
  if (state === 'cant-reach' || state === 'not-authorized') return 'critical';
  if (state === 'not-compatible' || state === 'identity-changed' || state === 'stale') return 'warn';
  return 'ok';
}

function WarnIcon({level}: {level: 'warn' | 'critical'}) {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role="img"
    aria-label={level === 'critical' ? 'Critical: storage almost full' : 'Warning: storage getting full'}>
    <path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z" />
    <path d="M12 9v4m0 4h.01" />
  </svg>;
}

function CheckIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m5 12 4 4L19 6" />
  </svg>;
}

function Metrics({snapshot, dimmed, level}: {snapshot: Snapshot; dimmed: boolean; level: Level}) {
  return <dl className={dimmed ? 'metrics dimmed' : 'metrics'}>
    <div><dt>CPU</dt><dd><span>{Math.round(snapshot.cpu)}<small>%</small></span></dd></div>
    <div><dt>Memory</dt><dd><span>{Math.round(snapshot.memory)}<small>%</small></span></dd></div>
    <div className={`disk-${level}`}>
      <dt>Storage</dt>
      {snapshot.disk === null
        ? <dd><span aria-hidden="true">—</span><span className="sr-only">unavailable</span></dd>
        : <dd><span>{Math.round(snapshot.disk)}<small>%</small></span>{level !== 'ok' && <WarnIcon level={level} />}</dd>}
    </div>
  </dl>;
}

function CardActions({label, defaultLabel, onRename, onRemove}: {
  label: string;
  defaultLabel: string;
  onRename: (label: string | null) => void;
  onRemove: () => void;
}) {
  const [mode, setMode] = useState<'idle' | 'rename' | 'remove'>('idle');
  const [editLabel, setEditLabel] = useState('');
  const renameButton = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<typeof renameButton | null>(null);

  useLayoutEffect(() => {
    if (mode === 'idle') {
      returnFocus.current?.current?.focus();
      returnFocus.current = null;
    }
  }, [mode]);

  function close(button: typeof renameButton) {
    returnFocus.current = button;
    setMode('idle');
  }

  return <div className="card-actions">
    {mode === 'idle' && <>
      <button className="text-button" aria-label={`Rename ${label}`} ref={renameButton} onClick={() => {
        setEditLabel(label);
        setMode('rename');
      }}>Rename</button>
      <button className="text-button" aria-label={`Remove ${label}`} ref={removeButton}
        onClick={() => setMode('remove')}>Remove</button>
    </>}
    {mode === 'rename' && <form className="rename-form" onSubmit={event => {
      event.preventDefault();
      onRename(editLabel.trim() || null);
      close(renameButton);
    }} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close(renameButton);
      }
    }}>
      <input aria-label="Local label" autoFocus enterKeyHint="done" maxLength={64} placeholder={defaultLabel}
        value={editLabel} onChange={event => setEditLabel(event.target.value)} />
      <button className="button primary">Save</button>
      <button className="text-button" type="button" onClick={() => close(renameButton)}>Cancel</button>
    </form>}
    {mode === 'remove' && <div className="remove-confirmation" role="group" aria-label={`Remove ${label}?`}
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(removeButton); } }}>
      <p>Remove {label} from this list?</p>
      <div className="form-actions">
        <button className="text-button" autoFocus onClick={() => close(removeButton)}>Cancel</button>
        <button className="button destructive" onClick={onRemove}>Remove</button>
      </div>
    </div>}
  </div>;
}

type CardProps = {
  machineKey: string;
  address: string | null;
  hostId: string | null;
  label?: string | null;
  refresh: number;
  onLevel: (key: string, level: ReportedLevel) => void;
  onPinSelf?: (hostId: string) => void;
  onTrust: (hostId: string) => void;
  onRename?: (label: string | null) => void;
  onRemove?: () => void;
};

function FleetCard({
  machineKey, address, hostId, label, refresh, onLevel, onPinSelf, onTrust, onRename, onRemove,
}: CardProps) {
  const headingId = useId();
  const [status, setStatus] = useState<CardStatus>({state: 'connecting'});
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => {
    const snapshots = loadSnapshots(storage);
    const stored = hostId && Object.hasOwn(snapshots, hostId) ? snapshots[hostId] : null;
    return stored && Number.isFinite(new Date(stored.at).getTime()) ? stored : null;
  });
  const [now, setNow] = useState(Date.now);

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
  const state = showStaleState ? 'stale' : status.state;
  const disk = diskLevel(snapshot?.disk ?? null);
  const level = cardLevel(state, disk);
  const reportedLevel = status.state === 'connecting' ? 'pending' : level;
  const identityChanged = status.state === 'identity-changed';
  const dimmed = stale || status.state !== 'online';
  const self = address === null;
  const defaultLabel = self && location.protocol === 'http:'
    ? location.hostname
    : (address ?? location.hostname).split(/[.:]/)[0];
  const name = label || defaultLabel;

  useEffect(() => {
    onLevel(machineKey, reportedLevel);
  }, [machineKey, onLevel, reportedLevel]);

  return <article className="fleet-card" data-level={level} aria-labelledby={headingId}>
    <div className="card-body">
      <div className="card-heading">
        <h2 id={headingId}>
          {identityChanged ? name : <a className="card-link" href={self ? '/' : `https://${address}/`}>{name}</a>}
          {self && <span className="self-tag">This machine</span>}
        </h2>
        <span className="card-state" data-state={state}>
          <span className="state-dot" aria-hidden="true" />
          {statusLabel[state]}
        </span>
        {identityChanged ? <span className="card-chevron" aria-hidden="true" /> : <svg className="card-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 18 6-6-6-6" />
        </svg>}
      </div>
      {snapshot && !identityChanged && <>
        <Metrics snapshot={snapshot} dimmed={dimmed} level={disk} />
        {dimmed && <p className={now - snapshot.at > 3_600_000 ? 'last-seen old' : 'last-seen'}>
          <time dateTime={new Date(snapshot.at).toISOString()}>Last reading {ago(snapshot.at, now)} · {when(snapshot.at, now)}</time>
        </p>}
      </>}
      {(status.state === 'cant-reach' || status.state === 'not-authorized' || status.state === 'not-compatible') &&
        <p className="card-note">{failureNote(status)}</p>}
    </div>
    {identityChanged && <div className="identity-change">
      <p>A different Homebase now answers at this address (host ID <code>{hostId?.slice(0, 8)}</code> → <code>{status.newHostId.slice(0, 8)}</code>). Trust it only if you reinstalled or replaced this machine.</p>
      <button className="button" onClick={() => onTrust(status.newHostId)}>Trust the new one</button>
    </div>}
    {onRename && onRemove && <CardActions label={name} defaultLabel={defaultLabel} onRename={onRename} onRemove={onRemove} />}
  </article>;
}

function AddMachineForm({onSave, onClose}: {onSave: (machine: Machine) => void; onClose: () => void}) {
  const [input, setInput] = useState('');
  const [checking, setChecking] = useState(false);
  const [verified, setVerified] = useState<(Identity & {address: string}) | null>(null);
  const [failure, setFailure] = useState<(Failure & {address: string}) | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const snippet = `"access": {"allowedOrigins": ["${location.origin}"]}`;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking) return;
    setError('');
    if (verified) {
      try {
        onSave({...verified, label: null, addedAt: Date.now()});
      } catch (error) {
        setError(error instanceof Error ? error.message : 'Unable to add machine');
      }
      return;
    }

    setFailure(null);
    setCopied(false);
    const address = normalizeAddress(input.trim());
    if (!address) {
      setError('Enter just the address, like nas.tail1234.ts.net:8443 (no http://, no path).');
      return;
    }
    setChecking(true);
    const result = await lookupIdentity(address);
    setChecking(false);
    if (result.state === 'verified') setVerified({address, ...result.identity});
    else setFailure({...result, address});
  }

  function copy() {
    void navigator.clipboard?.writeText(snippet).then(() => setCopied(true), () => {});
  }

  return <form className="add-form" onSubmit={submit}>
    <label htmlFor="fleet-address">Tailnet address</label>
    <input id="fleet-address" type="text" autoFocus inputMode="url" enterKeyHint="go" autoCapitalize="none"
      autoComplete="off" autoCorrect="off" spellCheck={false}
      aria-describedby="fleet-address-help fleet-address-status" aria-invalid={Boolean(error || failure)}
      placeholder="machine.tailnet.ts.net:8443" value={input} disabled={checking} onChange={event => {
        setInput(event.target.value);
        setVerified(null);
        setFailure(null);
        setError('');
        setCopied(false);
      }} />
    <p id="fleet-address-help" className="field-help">The address you open its dashboard at, e.g. nas.tail1234.ts.net:8443</p>
    <div id="fleet-address-status" aria-live="polite">
      {verified && <p className="verified"><CheckIcon /> Found <strong>{verified.displayName}</strong> · host ID <code>{verified.hostId.slice(0, 8)}</code></p>}
      {error && <p className="form-error">{error}</p>}
      {failure?.state === 'cant-reach' && <>
        <p className="form-error">Can’t reach {failure.address}.</p>
        <p>On that machine, add this page’s origin to config.json, then restart Homebase:</p>
        <div className="origin-entry">
          <code>{snippet}</code>
          {typeof navigator.clipboard?.writeText === 'function' &&
            <button type="button" className="text-button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>}
        </div>
      </>}
      {failure?.state === 'not-authorized' && <p className="form-error">No access: {failureNote(failure)}</p>}
      {failure?.state === 'not-compatible' && <p className="form-error">Not compatible (HTTP {failure.status}): {failureNote(failure)}</p>}
    </div>
    <div className="form-actions">
      <button className="button primary" disabled={checking || !input.trim()}>
        {verified ? `Add ${verified.displayName}` : checking ? 'Checking…' : 'Verify'}
      </button>
      <button type="button" className="text-button" onClick={onClose}>Cancel</button>
    </div>
  </form>;
}

function cardKey(address: string | null, hostId: string | null) {
  return JSON.stringify([address, hostId]);
}

type FocusTarget = {kind: 'add-button' | 'added-card'} | {kind: 'after-remove'; index: number};

export function FleetPage() {
  const local = location.protocol === 'http:';
  const [selfHostId, setSelfHostId] = useState(loadSelfHostId);
  const [machines, setMachines] = useState(() => loadRegistry(storage));
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [levels, setLevels] = useState<Record<string, ReportedLevel>>({});
  const cardsRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const focusTarget = useRef<FocusTarget | null>(null);

  const pinSelf = useCallback((hostId: string) => {
    try {
      storage.setItem(SELF_KEY, JSON.stringify({hostId}));
    } catch {
      // Keep the pin for this session if storage is unavailable.
    }
    setSelfHostId(hostId);
  }, []);

  const reportLevel = useCallback((key: string, level: ReportedLevel) => {
    setLevels(previous => previous[key] === level ? previous : {...previous, [key]: level});
  }, []);

  function forgetLevel(key: string) {
    setLevels(previous => {
      const next = {...previous};
      delete next[key];
      return next;
    });
  }

  const closeAddForm = useCallback(() => {
    focusTarget.current = {kind: 'add-button'};
    setAdding(false);
  }, []);

  useLayoutEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = null;
    if (target.kind === 'after-remove') {
      const nextLink = Array.from(cardsRef.current?.children ?? [])
        .slice(target.index + 1) // The own machine precedes registry entries.
        .map(card => card.querySelector<HTMLAnchorElement>('.card-link'))
        .find(link => link !== null);
      (nextLink ?? addButtonRef.current ?? document.getElementById('fleet-address'))?.focus();
      return;
    }
    addButtonRef.current?.focus({preventScroll: target.kind === 'added-card'});
    if (target.kind === 'added-card') cardsRef.current?.lastElementChild?.scrollIntoView({block: 'nearest'});
  }, [adding, machines]);

  useEffect(() => {
    if (refresh === 0) return;
    const timer = window.setTimeout(() => setRefreshing(false), 800);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  function updateRegistry(next: Machine[]) {
    saveRegistry(storage, next);
    setMachines(next);
  }

  const selfKey = cardKey(null, selfHostId);
  const visibleMachines = local ? [] : machines;
  const activeLevels = [selfKey, ...visibleMachines.map(machine => cardKey(machine.address, machine.hostId))]
    .map(key => levels[key] ?? 'pending');
  const total = activeLevels.length;
  const attention = activeLevels.filter(level => level === 'warn' || level === 'critical').length;
  const checking = activeLevels.includes('pending');
  const summaryLevel = checking ? 'pending' : activeLevels.includes('critical') ? 'critical' : attention ? 'warn' : 'ok';
  const summary = checking ? `Checking ${total} ${total === 1 ? 'machine' : 'machines'}…`
    : attention ? `${attention} of ${total} ${attention === 1 ? 'needs' : 'need'} attention`
    : total === 1 ? '1 machine OK' : `All ${total} machines OK`;
  useStatusFavicon(summaryLevel);
  useEffect(() => {
    document.title = `${attention ? `(${attention}) ` : ''}Fleet · Homebase`;
  }, [attention]);

  return <main className="fleet">
    <header className="fleet-header">
      <a className="brand" href="/" title="This machine’s dashboard">
        <span className="brand-symbol"><LogoMark level={summaryLevel} size={19} /></span>
        <span className="brand-word">homebase<span className={`brand-period level-${summaryLevel}`}>.</span></span>
      </a>
      <div className="header-actions">
        {!local && machines.length > 0 && <button className="text-button" aria-pressed={editing}
          onClick={() => setEditing(value => !value)}>{editing ? 'Done' : 'Edit'}</button>}
        <button className="button refresh" aria-label="Refresh" onClick={() => {
          setRefreshing(true);
          setRefresh(value => value + 1);
        }}>
          <svg key={refresh} className={refreshing ? 'spin' : undefined} width="18" height="18"
            viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
            <path d="M8 16H3v5" />
          </svg>
        </button>
        <span className="sr-only" aria-live="polite">{refreshing ? 'Refreshing' : ''}</span>
      </div>
    </header>
    <div className="page-heading">
      <h1>Fleet</h1>
      <p className="fleet-summary" aria-live="polite" data-level={summaryLevel}>
        {summaryLevel === 'ok' && <span className="state-dot" aria-hidden="true" />}
        {summary}
      </p>
    </div>
    {local && <p className="local-note">Open the fleet page through your tailnet address to see other machines.</p>}
    <div className="cards" ref={cardsRef}>
      <FleetCard key={selfKey} machineKey={selfKey} address={null} hostId={selfHostId}
        refresh={refresh} onLevel={reportLevel} onPinSelf={pinSelf}
        onTrust={hostId => {
          if (selfHostId !== null) clearSnapshot(storage, selfHostId);
          forgetLevel(selfKey);
          pinSelf(hostId);
        }} />
      {visibleMachines.map((machine, index) => {
        const key = cardKey(machine.address, machine.hostId);
        return <FleetCard key={key} machineKey={key} address={machine.address} hostId={machine.hostId}
          label={machine.label} refresh={refresh} onLevel={reportLevel}
          onRename={editing ? label => updateRegistry(renameMachine(machines, machine.address, label)) : undefined}
          onRemove={editing ? () => {
            focusTarget.current = {kind: 'after-remove', index};
            updateRegistry(removeMachine(machines, machine.address));
            forgetLevel(key);
            if (machines.length === 1) setEditing(false);
          } : undefined}
          onTrust={hostId => {
            clearSnapshot(storage, machine.hostId);
            forgetLevel(key);
            updateRegistry(machines.map(saved => saved.address === machine.address ? {...saved, hostId} : saved));
          }} />;
      })}
    </div>
    {!local && machines.length === 0 && !adding &&
      <p className="local-note">Add your other machines by their tailnet address. Each one needs this page’s origin, <code>{location.origin}</code>, in its access.allowedOrigins.</p>}
    {!local && (adding
      ? <AddMachineForm onClose={closeAddForm} onSave={machine => {
        if (machine.address === normalizeAddress(location.host) || machine.hostId === selfHostId) throw new Error('Already added');
        updateRegistry(addMachine(machines, machine));
        focusTarget.current = {kind: 'added-card'};
        setAdding(false);
      }} />
      : <button className="button add-machine" ref={addButtonRef} onClick={() => setAdding(true)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>Add machine</button>)}
    <a className="dashboard-link" href="/">This machine’s dashboard</a>
  </main>;
}
