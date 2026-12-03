import {useCallback, useEffect, useRef, useState} from 'react';
import {fetchDiscovery, probeCandidatesBounded} from './api';
import type {CandidateProbeResult, DiscoveryCandidate} from './api';
import {buildAllowLink} from './state.mjs';
import type {Machine} from './state.mjs';

export function DiscoveryPanel({
  existingMachines,
  selfHostId,
  selfAddress,
  onAdd,
  onUpdateEndpoint,
  onClose,
}: {
  existingMachines: readonly Machine[];
  selfHostId: string | null;
  selfAddress: string | null;
  onAdd: (machine: Machine) => void;
  onUpdateEndpoint: (hostId: string, newAddress: string, displayName: string) => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<'loading' | 'probing' | 'done' | 'error'>('loading');
  const [error, setError] = useState('');
  const [tailnet, setTailnet] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<DiscoveryCandidate[]>([]);
  const [results, setResults] = useState<Record<string, CandidateProbeResult>>({});
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const cliCommand = `homebase allow ${location.origin}`;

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

  const runScan = useCallback(async (refresh: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setPhase('loading');
    setError('');
    setResults({});

    const discovery = await fetchDiscovery(refresh, controller.signal);
    if (controller.signal.aborted) return;
    if (!discovery.ok) {
      setError(discovery.error);
      setPhase('error');
      return;
    }

    const {enabled, available, tailnet: foundTailnet, candidates: found, error: discErr} = discovery.data;
    setTailnet(foundTailnet);
    if (!enabled) {
      setError('Finding nearby computers is turned off on this machine. You can turn it on in Host → Settings.');
      setPhase('error');
      return;
    }
    if (!available) {
      setError(discErr || 'Tailscale is not available on this machine.');
      setPhase('error');
      return;
    }

    setCandidates(found);
    if (found.length === 0) {
      setPhase('done');
      return;
    }

    setPhase('probing');
    await probeCandidatesBounded(found, {
      concurrency: 3,
      signal: controller.signal,
      onResult(result) {
        setResults(prev => ({...prev, [result.candidate.dnsName]: result}));
      },
    });
    if (!controller.signal.aborted) setPhase('done');
  }, []);

  useEffect(() => {
    void runScan(false);
    return () => abortRef.current?.abort();
  }, [runScan]);

  const checkedCount = Object.keys(results).length;
  const verifiedItems: Array<Extract<CandidateProbeResult, {state: 'verified'}>> = [];
  const noAccessItems: Array<Extract<CandidateProbeResult, {state: 'not-authorized' | 'not-compatible'}>> = [];
  const onlineUnreached: DiscoveryCandidate[] = [];
  let offlineCount = 0;

  for (const candidate of candidates) {
    const res = results[candidate.dnsName];
    if (!res) continue;
    if (res.state === 'verified') verifiedItems.push(res);
    else if (res.state === 'not-authorized' || res.state === 'not-compatible') noAccessItems.push(res);
    else if (res.state === 'cant-reach' && candidate.online && candidate.addresses.length > 0) onlineUnreached.push(candidate);
    else offlineCount++;
  }

  function copySnippet() {
    void navigator.clipboard?.writeText(cliCommand).then(() => setCopied(true), () => {});
  }

  return <section className="panel-card" aria-label="Find machines on Tailscale">
    <div className="panel-header">
      <div>
        <h2>Find machines</h2>
        <p className="field-help">
          {tailnet ? `Checking your computers on Tailscale.` : 'Looking up your computers on Tailscale.'}
        </p>
      </div>
      <div className="panel-header-actions">
        <button type="button" className="text-button" disabled={phase === 'loading' || phase === 'probing'}
          onClick={() => void runScan(true)}>Rescan</button>
        <button type="button" className="text-button" onClick={onClose}>Close</button>
      </div>
    </div>

    {phase === 'loading' && <p className="panel-status">Looking for your computers on Tailscale…</p>}
    {phase === 'probing' && <p className="panel-status">Checking {checkedCount} of {candidates.length} computers…</p>}
    {phase === 'error' && <p className="form-error">{error}</p>}

    {phase !== 'error' && candidates.length === 0 && phase === 'done' && (
      <p className="panel-status">No other computers found on Tailscale.</p>
    )}

    {verifiedItems.length > 0 && <ul className="discovery-list">
      {verifiedItems.map(item => {
        const isSelf = item.address === selfAddress || (selfHostId !== null && item.identity.hostId === selfHostId);
        const savedByAddress = existingMachines.find(m => m.address === item.address);
        const savedByHost = existingMachines.find(m => m.hostId === item.identity.hostId);
        const moved = savedByHost && savedByHost.address !== item.address;
        const alreadySaved = isSelf || Boolean(savedByAddress && savedByAddress.hostId === item.identity.hostId);
        const addressConflict = Boolean(savedByAddress && savedByAddress.hostId !== item.identity.hostId);

        return <li key={item.candidate.dnsName} className="discovery-item">
          <div className="discovery-meta">
            <strong>{item.identity.displayName}</strong>
            <span className="discovery-sub">
              <code>{item.address}</code> · host ID <code>{item.identity.hostId.slice(0, 8)}</code>
            </span>
          </div>
          {alreadySaved
            ? <span className="discovery-tag">Added</span>
            : addressConflict
              ? <span className="discovery-tag warn">ID conflict</span>
              : moved
                ? <button type="button" className="button" onClick={() => onUpdateEndpoint(
                  item.identity.hostId, item.address, item.identity.displayName,
                )}>Update address</button>
                : <button type="button" className="button primary" onClick={() => onAdd({
                  address: item.address,
                  hostId: item.identity.hostId,
                  displayName: item.identity.displayName,
                  label: null,
                  addedAt: Date.now(),
                })}>Add</button>}
        </li>;
      })}
    </ul>}

    {noAccessItems.length > 0 && <ul className="discovery-list">
      {noAccessItems.map(item => (
        <li key={item.candidate.dnsName} className="discovery-item">
          <div className="discovery-meta">
            <strong>{item.candidate.name}</strong>
            <span className="discovery-sub">
              {item.state === 'not-authorized'
                ? 'Running Homebase, but your Tailscale account doesn’t have permission on this computer.'
                : 'Needs a newer Homebase (2.1 or later) to connect.'}
            </span>
          </div>
          <span className="discovery-tag warn">{item.state === 'not-authorized' ? 'No access' : 'Incompatible'}</span>
        </li>
      ))}
    </ul>}

    {onlineUnreached.length > 0 && <div className="discovery-footnote">
      <p className="field-help">
        Online computers not connected to this Fleet page yet:
      </p>
      <ul className="discovery-list">
        {onlineUnreached.map(candidate => (
          <li key={candidate.dnsName} className="discovery-item">
            <div className="discovery-meta">
              <strong>{candidate.name}</strong>
              <span className="discovery-sub">{candidate.os}</span>
            </div>
            <a className="button connect-link" href={buildAllowLink(candidate.addresses[0], location.origin)}>
              Connect →
            </a>
          </li>
        ))}
      </ul>
      <details className="advanced-box">
        <summary>Advanced: terminal command</summary>
        <div className="origin-entry">
          <code>{cliCommand}</code>
          {typeof navigator.clipboard?.writeText === 'function' &&
            <button type="button" className="text-button" onClick={copySnippet}>{copied ? 'Copied' : 'Copy'}</button>}
        </div>
      </details>
    </div>}

    {phase === 'done' && offlineCount > 0 && <p className="field-help">
      {offlineCount} offline {offlineCount === 1 ? 'computer' : 'computers'} skipped.
    </p>}
  </section>;
}
