import {useCallback, useEffect, useMemo, useState} from 'react';
import {encodeQr} from '../../server/qr.mjs';
import {fetchFleetOrigins, mutateFleetOrigin} from './api';
import type {FleetOriginsResponse} from './api';

function QrSvg({value}: {value: string}) {
  const {full, path} = useMemo(() => {
    const qr = encodeQr(value);
    const border = 3;
    let d = '';
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r * qr.size + c]) d += `M${c + border},${r + border}h1v1h-1z`;
      }
    }
    return {full: qr.size + border * 2, path: d};
  }, [value]);

  return <svg className="qr-svg" viewBox={`0 0 ${full} ${full}`} shapeRendering="crispEdges" role="img"
    aria-label="Pairing QR code for this machine">
    <rect width={full} height={full} fill="#fff" />
    <path d={path} fill="#0d0e10" />
  </svg>;
}

export function SharePanel({onClose}: {onClose: () => void}) {
  const [data, setData] = useState<FleetOriginsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyOrigin, setBusyOrigin] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<'pair' | 'install' | false>(false);
  const installCommand = `curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash -s -- --fleet ${location.origin}`;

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

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    const res = await fetchFleetOrigins(signal);
    if (signal?.aborted) return;
    setLoading(false);
    if (res.ok) setData(res.data);
    else setError(res.error);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function removeOrigin(origin: string) {
    setBusyOrigin(origin);
    setError('');
    const res = await mutateFleetOrigin('remove', origin);
    setBusyOrigin(null);
    if (res.ok) setData(prev => ({origins: res.data.origins, endpoint: res.data.endpoint, pairingUrl: prev?.pairingUrl ?? null}));
    else setError(res.error);
  }

  function copyText(kind: 'pair' | 'install', text: string) {
    void navigator.clipboard?.writeText(text).then(() => setCopied(kind), () => {});
  }

  return <section className="panel-card" aria-label="Share this machine and manage Fleet access">
    <div className="panel-header">
      <div>
        <h2>Share &amp; access</h2>
        <p className="field-help">Scan this code from your phone to add this machine, or manage which Fleet pages can see it.</p>
      </div>
      <button type="button" className="text-button" onClick={onClose}>Close</button>
    </div>

    {loading && <p className="panel-status">Loading…</p>}
    {error && <p className="form-error">{error}</p>}

    {!loading && data && <>
      {data.pairingUrl && <div className="qr-box">
        <QrSvg value={data.pairingUrl} />
        <div className="qr-meta">
          <p>Point your phone camera here to add this machine to Fleet.</p>
          {typeof navigator.clipboard?.writeText === 'function' && (
            <button type="button" className="button" onClick={() => data.pairingUrl && copyText('pair', data.pairingUrl)}>
              {copied === 'pair' ? 'Copied link' : 'Copy link'}
            </button>
          )}
        </div>
      </div>}

      <div className="origins-section">
        <h3>Connected Fleet pages</h3>
        {data.origins.length === 0
          ? <p className="field-help">No other Fleet pages are connected to this machine yet.</p>
          : <ul className="discovery-list">
            {data.origins.map(origin => (
              <li key={origin} className="discovery-item">
                <div className="discovery-meta">
                  <strong>{new URL(origin).hostname.split('.')[0]}</strong>
                  <span className="discovery-sub"><code>{origin}</code></span>
                </div>
                <button type="button" className="text-button" disabled={busyOrigin === origin}
                  onClick={() => void removeOrigin(origin)}>
                  {busyOrigin === origin ? 'Removing…' : 'Disconnect'}
                </button>
              </li>
            ))}
          </ul>}
      </div>

      <details className="advanced-box">
        <summary>Setting up a brand-new Linux computer? Show install command</summary>
        <p className="field-help">Run this once on a new Linux machine to install Homebase, turn on Tailscale access, and connect it to this Fleet page:</p>
        <div className="origin-entry">
          <code>{installCommand}</code>
          {typeof navigator.clipboard?.writeText === 'function' && (
            <button type="button" className="text-button" onClick={() => copyText('install', installCommand)}>
              {copied === 'install' ? 'Copied' : 'Copy'}
            </button>
          )}
        </div>
      </details>
    </>}
  </section>;
}
