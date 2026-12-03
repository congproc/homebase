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
  const [copied, setCopied] = useState(false);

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

  function copyLink() {
    if (!data?.pairingUrl) return;
    void navigator.clipboard?.writeText(data.pairingUrl).then(() => setCopied(true), () => {});
  }

  return <section className="panel-card" aria-label="Pair this machine and manage allowed fleet origins">
    <div className="panel-header">
      <div>
        <h2>Pair &amp; fleet access</h2>
        <p className="field-help">Scan this QR from another phone or manage which Fleet pages can read this machine.</p>
      </div>
      <button type="button" className="text-button" onClick={onClose}>Close</button>
    </div>

    {loading && <p className="panel-status">Loading pairing info…</p>}
    {error && <p className="form-error">{error}</p>}

    {!loading && data && <>
      {data.pairingUrl && <div className="qr-box">
        <QrSvg value={data.pairingUrl} />
        <div className="qr-meta">
          <p>Scan with your phone camera, or copy the secret-free pairing link into another Fleet page.</p>
          {typeof navigator.clipboard?.writeText === 'function' && (
            <button type="button" className="button" onClick={copyLink}>
              {copied ? 'Copied pairing link' : 'Copy pairing link'}
            </button>
          )}
        </div>
      </div>}

      <div className="origins-section">
        <h3>Allowed fleet origins</h3>
        {data.origins.length === 0
          ? <p className="field-help">No other Fleet pages are currently allowed to read this machine.</p>
          : <ul className="discovery-list">
            {data.origins.map(origin => (
              <li key={origin} className="discovery-item">
                <code className="discovery-sub">{origin}</code>
                <button type="button" className="text-button" disabled={busyOrigin === origin}
                  onClick={() => void removeOrigin(origin)}>
                  {busyOrigin === origin ? 'Removing…' : 'Remove'}
                </button>
              </li>
            ))}
          </ul>}
      </div>
    </>}
  </section>;
}
