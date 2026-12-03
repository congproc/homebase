import {useCallback, useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {LogoMark, useStatusFavicon} from '../components/brand';
import {purgeHostCache, recordMetricSample} from '../lib/offline-store';
import {AddMachineForm} from './AddMachineForm';
import {failureNote, fetchResult, lookupIdentity, mutateFleetOrigin} from './api';
import type {Failure} from './api';
import {DiscoveryPanel} from './DiscoveryPanel';
import {ago, when} from './format.mjs';
import {RegistryTransfer} from './RegistryTransfer';
import {SharePanel} from './SharePanel';
import {
  addMachine, buildAllowLink, classify, clearSnapshot, diskLevel, isHostId, isStale, loadRegistry, loadSnapshots,
  normalizeAddress, parseAllowOriginHash, parsePairingInput, POLL_MS, removeMachine, renameMachine,
  saveRegistry, saveSnapshot, STALE_MS, trustMachine, updateMachineEndpoint,
} from './state.mjs';
import type {Machine, PairingPayload, Snapshot} from './state.mjs';

const SELF_KEY = 'homebase.fleet.self.v1';
const storage = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
};

type CardStatus =
  | {state: 'connecting' | 'online'}
  | Failure
  | {state: 'identity-changed'; newHostId: string; newDisplayName: string | null};
type Level = 'ok' | 'warn' | 'critical';
type ReportedLevel = Level | 'pending';
type ActivePanel = null | 'add' | 'discover' | 'transfer' | 'share';
type AllowRequest = {origin: string; label: string};

const statusLabel = {
  connecting: 'Connecting',
  online: 'Online',
  'cant-reach': 'Can’t reach',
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

function CardActions({label, rawLabel, defaultLabel, onRename, onRemove}: {
  label: string;
  rawLabel: string | null;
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
        setEditLabel(rawLabel ?? '');
        setMode('rename');
      }}>Rename</button>
      <button className="text-button" aria-label={`Remove ${label}`} ref={removeButton}
        onClick={() => setMode('remove')}>Remove</button>
    </>}
    {mode === 'rename' && <form className="rename-form" onSubmit={event => {
      event.preventDefault();
      const trimmed = editLabel.trim();
      onRename(trimmed && trimmed !== defaultLabel ? trimmed : null);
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
  onPinSelf?: (hostId: string, displayName: string) => void;
  onSelfDisplayName?: (displayName: string) => void;
  onTrust: (hostId: string, displayName: string | null) => {ok: true} | {ok: false; error: string};
  onRename?: (label: string | null) => void;
  onRemove?: () => void;
};

function FleetCard({
  machineKey, address, hostId, label = null, refresh, onLevel, onPinSelf, onSelfDisplayName, onTrust, onRename, onRemove,
}: CardProps) {
  const headingId = useId();
  const [status, setStatus] = useState<CardStatus>({state: 'connecting'});
  const [trustError, setTrustError] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => {
    const snapshots = loadSnapshots(storage);
    const stored = hostId && Object.hasOwn(snapshots, hostId) ? snapshots[hostId] : null;
    return stored && Number.isFinite(new Date(stored.at).getTime()) ? stored : null;
  });
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    let timer: number | undefined;
    let requestId = 0;
    let activeController: AbortController | null = null;
    const saved: Machine | null = hostId === null
      ? null
      : {address: address ?? location.host, hostId, displayName: '', label: null, addedAt: 0};

    async function poll() {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const request = ++requestId;
      setNow(Date.now());
      if (saved === null) {
        const result = await lookupIdentity(null, controller.signal);
        if (request !== requestId || controller.signal.aborted) return;
        if (result.state === 'verified') onPinSelf?.(result.identity.hostId, result.identity.displayName);
        else setStatus(result);
        return;
      }

      const result = await fetchResult('summary', address, controller.signal);
      if (request !== requestId || controller.signal.aborted) return;
      const reading = classify(result, saved);
      if (reading.state === 'online') {
        const {cpu, memory, disk, displayName} = reading.data;
        if (address === null && displayName) onSelfDisplayName?.(displayName);
        const at = Date.now();
        const values = {
          cpu: cpu.percent,
          memory: memory.percent,
          disk: disk && Number.isFinite(disk.percent) ? disk.percent : null,
          at,
        };
        saveSnapshot(storage, saved.hostId, values);
        void recordMetricSample(saved.hostId, {at, cpu: values.cpu, memory: values.memory, disk: values.disk});
        setSnapshot(values);
        setNow(at);
        setTrustError('');
      } else if (reading.state === 'not-authorized') {
        // Clear cached data immediately on detected revocation.
        clearSnapshot(storage, saved.hostId);
        void purgeHostCache(saved.hostId);
        setSnapshot(null);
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
        activeController?.abort();
      }
    }

    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      requestId++;
      activeController?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [address, hostId, onPinSelf, onSelfDisplayName, refresh]);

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
      {status.state === 'cant-reach' && address !== null && <div className="card-quick-action">
        <a className="button connect-link" href={buildAllowLink(address, location.origin)}>Allow access →</a>
      </div>}
    </div>
    {identityChanged && <div className="identity-change">
      <p>A different Homebase now answers at this address (host ID <code>{hostId?.slice(0, 8)}</code> → <code>{status.newHostId.slice(0, 8)}</code>). Trust it only if you reinstalled or replaced this machine.</p>
      <button className="button" onClick={() => {
        const res = onTrust(status.newHostId, status.newDisplayName);
        setTrustError(res.ok ? '' : res.error);
      }}>Trust the new one</button>
      {trustError && <p className="form-error trust-error">{trustError}</p>}
    </div>}
    {onRename && onRemove && <CardActions label={name} rawLabel={label} defaultLabel={defaultLabel} onRename={onRename} onRemove={onRemove} />}
  </article>;
}

function cardKey(address: string | null, hostId: string | null) {
  return JSON.stringify([address, hostId]);
}

type FocusTarget = {kind: 'add-button' | 'added-card'} | {kind: 'after-remove'; index: number};

function consumeInitialHash(local: boolean): {pairing: PairingPayload | null; allow: AllowRequest | null; error: string} {
  if (local) return {pairing: null, allow: null, error: ''};
  if (location.hash.startsWith('#pair=')) {
    const parsed = parsePairingInput(location.hash);
    window.history.replaceState(null, '', location.pathname + location.search);
    if (!parsed) return {pairing: null, allow: null, error: ''};
    return parsed.ok
      ? {pairing: parsed.pairing, allow: null, error: ''}
      : {pairing: null, allow: null, error: parsed.error};
  }
  if (location.hash.startsWith('#allow=')) {
    const parsed = parseAllowOriginHash(location.hash, location.hostname);
    window.history.replaceState(null, '', location.pathname + location.search);
    if (!parsed) return {pairing: null, allow: null, error: ''};
    return parsed.ok
      ? {pairing: null, allow: {origin: parsed.origin, label: parsed.label}, error: ''}
      : {pairing: null, allow: null, error: parsed.error};
  }
  return {pairing: null, allow: null, error: ''};
}

export function FleetPage() {
  const local = location.protocol === 'http:';
  const selfAddress = local ? null : normalizeAddress(location.host);
  const [initialHash] = useState(() => consumeInitialHash(local));
  const [selfHostId, setSelfHostId] = useState(loadSelfHostId);
  const [selfDisplayName, setSelfDisplayName] = useState<string | null>(null);
  const [tailscaleOrigin, setTailscaleOrigin] = useState<string | null>(null);
  const [machines, setMachines] = useState(() => loadRegistry(storage));
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [panel, setPanel] = useState<ActivePanel>(() => initialHash.pairing ? 'add' : null);
  const [pendingPairing, setPendingPairing] = useState<PairingPayload | null>(() => initialHash.pairing);
  const [pendingAllow, setPendingAllow] = useState<AllowRequest | null>(() => initialHash.allow);
  const [allowing, setAllowing] = useState(false);
  const [allowError, setAllowError] = useState('');
  const [pairNotice, setPairNotice] = useState(() => initialHash.error);
  const [editing, setEditing] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false);
  const [levels, setLevels] = useState<Record<string, ReportedLevel>>({});

  useEffect(() => {
    const onOffline = () => setOffline(true);
    const onOnline = () => { setOffline(false); setRefresh(v => v + 1); };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  useEffect(() => {
    if (!local) return;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await fetch('/api/v1/setup', {cache: 'no-store', signal: controller.signal});
        if (!response.ok) return;
        const body = await response.json() as {data?: {tailscale?: {origin?: unknown}}};
        const raw = typeof body?.data?.tailscale?.origin === 'string' ? body.data.tailscale.origin.trim() : '';
        let origin: string | null = null;
        try {
          const url = new URL(raw);
          // Only a plain HTTPS origin on this machine's Tailscale name (*.ts.net).
          if (url.protocol === 'https:' && !url.username && !url.password && url.hostname.endsWith('.ts.net')
            && (url.pathname === '/' || url.pathname === '') && !url.search && !url.hash) origin = url.origin;
        } catch { /* not a URL */ }
        if (!controller.signal.aborted && origin) setTailscaleOrigin(origin);
      } catch {
        // Optional setup check; keep the fallback message.
      }
    })();
    return () => controller.abort();
  }, [local]);
  const cardsRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const focusTarget = useRef<FocusTarget | null>(null);

  const pinSelf = useCallback((hostId: string, displayName?: string) => {
    try {
      storage.setItem(SELF_KEY, JSON.stringify({hostId}));
    } catch {
      // Keep the pin for this session if storage is unavailable.
    }
    setSelfHostId(hostId);
    if (displayName) setSelfDisplayName(displayName);
    setMachines(previous => {
      if (!previous.some(saved => saved.hostId === hostId)) return previous;
      const filtered = previous.filter(saved => saved.hostId !== hostId);
      saveRegistry(storage, filtered);
      return filtered;
    });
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

  const closePanel = useCallback(() => {
    focusTarget.current = {kind: 'add-button'};
    setPendingPairing(null);
    setPanel(null);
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
  }, [panel, machines]);

  useEffect(() => {
    if (refresh === 0) return;
    const timer = window.setTimeout(() => setRefreshing(false), 800);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  function updateRegistry(next: Machine[]) {
    saveRegistry(storage, next);
    setMachines(next);
  }

  function handleAddMachine(machine: Machine, closeAfter: boolean) {
    if (machine.address === selfAddress || (selfHostId !== null && machine.hostId === selfHostId)) {
      throw new Error('Already added');
    }
    updateRegistry(addMachine(machines, machine));
    if (closeAfter) {
      focusTarget.current = {kind: 'added-card'};
      setPendingPairing(null);
      setPanel(null);
    }
  }

  function handleUpdateEndpoint(hostId: string, newAddress: string, displayName: string, closeAfter: boolean) {
    const previous = machines.find(saved => saved.hostId === hostId);
    const result = updateMachineEndpoint(machines, hostId, newAddress, displayName);
    if (!result.ok) throw new Error(result.error);
    if (previous) forgetLevel(cardKey(previous.address, previous.hostId));
    updateRegistry(result.machines);
    if (closeAfter) {
      focusTarget.current = {kind: 'add-button'};
      setPendingPairing(null);
      setPanel(null);
    }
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

  async function confirmAllowOrigin() {
    if (!pendingAllow || allowing) return;
    setAllowing(true);
    setAllowError('');
    const result = await mutateFleetOrigin('add', pendingAllow.origin);
    setAllowing(false);
    if (!result.ok) {
      setAllowError(result.error);
      return;
    }
    const targetUrl = result.data.pairingUrl && result.data.pairingUrl.startsWith(`${pendingAllow.origin}/fleet#pair=`)
      ? result.data.pairingUrl
      : `${pendingAllow.origin}/fleet`;
    window.location.assign(targetUrl);
  }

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
    {offline && <div className="notice-banner offline-banner" role="status">
      <p>You’re offline — showing last saved readings in read-only mode.</p>
    </div>}
    {pairNotice && <div className="notice-banner" role="alert">
      <p>{pairNotice}</p>
      <button type="button" className="text-button" onClick={() => setPairNotice('')}>Dismiss</button>
    </div>}
    {pendingAllow && <section className="panel-card allow-card" aria-label="Connect to Fleet">
      <h2>Connect to <strong>{pendingAllow.label}</strong>?</h2>
      <p>
        Lets your Fleet page on <strong>{pendingAllow.label}</strong> show this machine’s CPU, memory, and storage.
        Your Tailscale login still protects access, and you can disconnect anytime under Share &amp; access.
      </p>
      {allowError && <p className="form-error">{allowError}</p>}
      <div className="form-actions">
        <button type="button" className="button primary" disabled={allowing} onClick={() => void confirmAllowOrigin()}>
          {allowing ? 'Connecting…' : `Connect & go back to ${pendingAllow.label}`}
        </button>
        <button type="button" className="text-button" disabled={allowing} onClick={() => {
          setPendingAllow(null);
          setAllowError('');
        }}>Cancel</button>
      </div>
    </section>}
    {local && <div className="local-callout">
      {tailscaleOrigin ? <>
        <p>To see and add your other computers, open Fleet through your private Tailscale address.</p>
        <a className="button primary" href={`${tailscaleOrigin}/fleet`}>Open Fleet on your private network →</a>
      </> : <>
        <p>To see your other computers, turn on phone access in Host → Quick setup.</p>
        <a className="button" href="/#host">Open Host → Quick setup</a>
      </>}
    </div>}
    <div className="cards" ref={cardsRef}>
      <FleetCard key={selfKey} machineKey={selfKey} address={null} hostId={selfHostId} label={selfDisplayName}
        refresh={refresh} onLevel={reportLevel} onPinSelf={pinSelf} onSelfDisplayName={setSelfDisplayName}
        onTrust={(hostId, displayName) => {
          if (selfHostId !== null) clearSnapshot(storage, selfHostId);
          forgetLevel(selfKey);
          pinSelf(hostId, displayName ?? undefined);
          return {ok: true};
        }} />
      {visibleMachines.map((machine, index) => {
        const key = cardKey(machine.address, machine.hostId);
        return <FleetCard key={key} machineKey={key} address={machine.address} hostId={machine.hostId}
          label={machine.label} refresh={refresh} onLevel={reportLevel}
          onRename={editing ? label => updateRegistry(renameMachine(machines, machine.address, label)) : undefined}
          onRemove={editing ? () => {
            focusTarget.current = {kind: 'after-remove', index};
            clearSnapshot(storage, machine.hostId);
            void purgeHostCache(machine.hostId);
            updateRegistry(removeMachine(machines, machine.address));
            forgetLevel(key);
            if (machines.length === 1) setEditing(false);
          } : undefined}
          onTrust={(newHostId, newDisplayName) => {
            const trusted = trustMachine(machines, machine.address, newHostId, newDisplayName, selfHostId);
            if (!trusted.ok) return trusted;
            clearSnapshot(storage, machine.hostId);
            void purgeHostCache(machine.hostId);
            forgetLevel(key);
            updateRegistry(trusted.machines);
            return {ok: true};
          }} />;
      })}
    </div>
    {!local && machines.length === 0 && panel === null &&
      <p className="local-note">Tap <strong>Find machines</strong> to discover your other computers on Tailscale, or tap <strong>Add machine</strong> to enter a name.</p>}
    {!local && panel === null && <div className="fleet-actions">
      <button className="button add-machine" ref={addButtonRef} onClick={() => { setPendingPairing(null); setPanel('add'); }}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        Add machine
      </button>
      <div className="secondary-actions">
        <button type="button" className="button" onClick={() => setPanel('discover')}>Find machines</button>
        <button type="button" className="button" onClick={() => setPanel('share')}>Share &amp; access</button>
        <button type="button" className="button" onClick={() => setPanel('transfer')}>Backup</button>
      </div>
    </div>}
    {!local && panel === 'add' && <AddMachineForm
      initialPairing={pendingPairing}
      existingMachines={machines}
      selfHostId={selfHostId}
      selfAddress={selfAddress}
      onClose={closePanel}
      onSave={machine => handleAddMachine(machine, true)}
      onUpdateEndpoint={(hostId, newAddress, displayName) => handleUpdateEndpoint(hostId, newAddress, displayName, true)}
    />}
    {!local && panel === 'discover' && <DiscoveryPanel
      existingMachines={machines}
      selfHostId={selfHostId}
      selfAddress={selfAddress}
      onClose={closePanel}
      onAdd={machine => handleAddMachine(machine, false)}
      onUpdateEndpoint={(hostId, newAddress, displayName) => handleUpdateEndpoint(hostId, newAddress, displayName, false)}
    />}
    {!local && panel === 'share' && <SharePanel onClose={closePanel} />}
    {!local && panel === 'transfer' && <RegistryTransfer
      machines={machines}
      selfAddress={selfAddress}
      selfHostId={selfHostId}
      selfDisplayName={selfDisplayName || location.hostname.split('.')[0] || 'homebase'}
      onImport={next => updateRegistry(next)}
      onClose={closePanel}
    />}
    <a className="dashboard-link" href="/">This machine’s dashboard</a>
  </main>;
}
