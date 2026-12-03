import {useCallback, useEffect, useMemo, useState} from 'react';
import type {ChangeEvent} from 'react';
import {clearAllOfflineData, clearOfflineHistory, getOfflineStats} from '../lib/offline-store';
import type {OfflineStats} from '../lib/offline-store';
import {applyRegistryImport, exportRegistry, planRegistryImport} from './state.mjs';
import type {ImportPlan, Machine} from './state.mjs';

function formatBytes(v: number) {
  return v >= 1024 ** 2 ? `${(v / 1024 ** 2).toFixed(1)} MB` : v >= 1024 ? `${(v / 1024).toFixed(1)} KB` : `${Math.round(v)} B`;
}

export function RegistryTransfer({
  machines,
  selfAddress,
  selfHostId,
  selfDisplayName,
  onImport,
  onClose,
}: {
  machines: readonly Machine[];
  selfAddress: string | null;
  selfHostId: string | null;
  selfDisplayName: string;
  onImport: (nextMachines: Machine[]) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'export' | 'import' | 'cache'>('export');
  const [copied, setCopied] = useState(false);
  const [rawInput, setRawInput] = useState('');
  const [includeMoves, setIncludeMoves] = useState(true);
  const [importError, setImportError] = useState('');
  const [appliedNote, setAppliedNote] = useState('');
  const [cacheStats, setCacheStats] = useState<OfflineStats | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);

  const loadStats = useCallback(async () => {
    setCacheStats(await getOfflineStats());
  }, []);

  useEffect(() => {
    if (tab === 'cache') void loadStats();
  }, [tab, loadStats]);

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

  const exportPayload = useMemo(() => {
    const self = selfAddress && selfHostId
      ? {address: selfAddress, hostId: selfHostId, displayName: selfDisplayName}
      : null;
    return JSON.stringify(exportRegistry(machines, {preferredOrigin: location.origin, self}), null, 2);
  }, [machines, selfAddress, selfHostId, selfDisplayName]);

  const parsedImport = useMemo<{ok: true; plan: ImportPlan} | {ok: false; error: string} | null>(() => {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    return planRegistryImport(trimmed, machines, {
      selfAddress,
      selfHostId,
      pageHostname: location.hostname,
    });
  }, [machines, rawInput, selfAddress, selfHostId]);

  function downloadExport() {
    const blob = new Blob([exportPayload + '\n'], {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'homebase-fleet-registry.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function copyExport() {
    void navigator.clipboard?.writeText(exportPayload).then(() => setCopied(true), () => {});
  }

  async function onFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setImportError('');
    setAppliedNote('');
    if (file.size > 256 * 1024) {
      setImportError('File is too large (max 256 KiB).');
      return;
    }
    try {
      setRawInput(await file.text());
    } catch {
      setImportError('Could not read the selected file.');
    }
  }

  function commitImport() {
    if (!parsedImport?.ok) return;
    const next = applyRegistryImport(machines, parsedImport.plan, {includeEndpointChanges: includeMoves});
    onImport(next);
    const addedCount = parsedImport.plan.added.length;
    const movedCount = includeMoves ? parsedImport.plan.endpointChanges.length : 0;
    setAppliedNote(`Imported ${addedCount} new ${addedCount === 1 ? 'machine' : 'machines'}${movedCount ? ` and updated ${movedCount} ${movedCount === 1 ? 'address' : 'addresses'}` : ''}.`);
    setRawInput('');
  }

  const actionableCount = parsedImport?.ok
    ? parsedImport.plan.added.length + (includeMoves ? parsedImport.plan.endpointChanges.length : 0)
    : 0;

  return <section className="panel-card" aria-label="Import or export fleet registry">
    <div className="panel-header">
      <div>
        <h2>Registry transfer</h2>
        <p className="field-help">
          Each browser origin keeps its own list. Use one preferred fleet origin (<code>{location.origin}</code>) and transfer between devices with a secret-free export.
        </p>
      </div>
      <button type="button" className="text-button" onClick={onClose}>Close</button>
    </div>

    <div className="tab-row" role="tablist" aria-label="Backup and offline cache">
      <button type="button" role="tab" aria-selected={tab === 'export'} className={tab === 'export' ? 'button primary' : 'button'}
        onClick={() => setTab('export')}>Export</button>
      <button type="button" role="tab" aria-selected={tab === 'import'} className={tab === 'import' ? 'button primary' : 'button'}
        onClick={() => { setTab('import'); setAppliedNote(''); }}>Import</button>
      <button type="button" role="tab" aria-selected={tab === 'cache'} className={tab === 'cache' ? 'button primary' : 'button'}
        onClick={() => setTab('cache')}>Cache</button>
    </div>

    {tab === 'export' && <div className="transfer-body">
      <p className="field-help">Contains only addresses, host IDs, and local labels — no passwords, tokens, or snapshots.</p>
      <pre className="transfer-preview"><code>{exportPayload}</code></pre>
      <div className="form-actions">
        <button type="button" className="button primary" onClick={downloadExport}>Download JSON</button>
        {typeof navigator.clipboard?.writeText === 'function' && (
          <button type="button" className="button" onClick={copyExport}>{copied ? 'Copied' : 'Copy JSON'}</button>
        )}
      </div>
    </div>}

    {tab === 'import' && <div className="transfer-body">
      <div className="file-row">
        <label className="button file-button">
          Choose JSON file
          <input type="file" accept="application/json,.json" className="sr-only" onChange={e => void onFileSelected(e)} />
        </label>
        <span className="field-help">or paste exported JSON below</span>
      </div>
      <textarea className="transfer-textarea" rows={5} aria-label="Fleet registry JSON"
        placeholder='{"format":"homebase.fleet.registry","version":1,"machines":[...]}'
        value={rawInput} onChange={e => { setRawInput(e.target.value); setImportError(''); setAppliedNote(''); }} />

      {importError && <p className="form-error">{importError}</p>}
      {appliedNote && <p className="verified">{appliedNote}</p>}
      {parsedImport && !parsedImport.ok && <p className="form-error">{parsedImport.error}</p>}

      {parsedImport?.ok && <div className="import-summary" aria-live="polite">
        <p>
          <strong>{parsedImport.plan.added.length}</strong> new ·{' '}
          <strong>{parsedImport.plan.endpointChanges.length}</strong> moved ·{' '}
          <strong>{parsedImport.plan.unchanged.length + parsedImport.plan.selfEntries.length}</strong> already present
          {parsedImport.plan.invalid > 0 ? ` · ${parsedImport.plan.invalid} skipped (invalid or other tailnet)` : ''}
        </p>
        {parsedImport.plan.preferredOrigin && parsedImport.plan.preferredOrigin !== location.origin && (
          <p className="field-help">
            Exported from preferred origin <code>{parsedImport.plan.preferredOrigin}</code>.
          </p>
        )}
        {parsedImport.plan.endpointChanges.length > 0 && <label className="checkbox-row">
          <input type="checkbox" checked={includeMoves} onChange={e => setIncludeMoves(e.target.checked)} />
          <span>Update {parsedImport.plan.endpointChanges.length} moved {parsedImport.plan.endpointChanges.length === 1 ? 'machine address' : 'machine addresses'} (same host ID)</span>
        </label>}
        {parsedImport.plan.conflicts.length > 0 && <div className="import-conflicts">
          <p className="conflict-title">
            {parsedImport.plan.conflicts.length} identity {parsedImport.plan.conflicts.length === 1 ? 'conflict' : 'conflicts'} skipped (never silently overwritten):
          </p>
          <ul>
            {parsedImport.plan.conflicts.map(c => (
              <li key={c.address}>
                <code>{c.address}</code> (saved <code>{c.existingHostId.slice(0, 8)}</code> vs imported <code>{c.importedHostId.slice(0, 8)}</code>)
              </li>
            ))}
          </ul>
        </div>}
      </div>}

      <div className="form-actions">
        <button type="button" className="button primary" disabled={actionableCount === 0} onClick={commitImport}>
          Import {actionableCount > 0 ? `(${actionableCount})` : ''}
        </button>
        <button type="button" className="text-button" onClick={onClose}>Cancel</button>
      </div>
    </div>}

    {tab === 'cache' && <div className="transfer-body">
      {!cacheStats
        ? <p className="panel-status">Measuring offline cache…</p>
        : <>
          <p>
            <strong>{formatBytes(cacheStats.totalBytes)}</strong> of {formatBytes(cacheStats.budgetBytes)} limit
            {cacheStats.swActive ? ' · Offline launch ready' : ''}
          </p>
          <p className="field-help">
            App files: {formatBytes(cacheStats.assetBytes)} · Snapshots: {formatBytes(cacheStats.snapshotBytes)} · History ({cacheStats.rollupCount} buckets): {formatBytes(cacheStats.rollupBytes)}.
            No passwords, tokens, or logs are cached.
          </p>
          <div className="form-actions">
            <button type="button" className="button" disabled={cacheBusy || cacheStats.rollupCount === 0} onClick={async () => {
              setCacheBusy(true);
              await clearOfflineHistory();
              await loadStats();
              setCacheBusy(false);
            }}>Clear history</button>
            <button type="button" className="button destructive" disabled={cacheBusy || (cacheStats.snapshotBytes === 0 && cacheStats.rollupBytes === 0)} onClick={async () => {
              setCacheBusy(true);
              await clearAllOfflineData();
              await loadStats();
              setCacheBusy(false);
            }}>Clear all cache</button>
          </div>
        </>}
    </div>}
  </section>;
}
