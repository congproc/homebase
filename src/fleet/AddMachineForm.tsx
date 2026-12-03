import {useCallback, useEffect, useRef, useState} from 'react';
import type {FormEvent} from 'react';
import {failureNote, lookupIdentity} from './api';
import type {Failure, Identity} from './api';
import {buildAllowLink, parsePairingInput, validateFleetAddress} from './state.mjs';
import type {Machine, PairingPayload} from './state.mjs';

function CheckIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m5 12 4 4L19 6" />
  </svg>;
}

type VerifiedState = Identity & {
  address: string;
  endpointMoveFrom?: string;
};

export function AddMachineForm({
  initialPairing = null,
  existingMachines,
  selfHostId,
  selfAddress,
  onSave,
  onUpdateEndpoint,
  onClose,
}: {
  initialPairing?: PairingPayload | null;
  existingMachines: readonly Machine[];
  selfHostId: string | null;
  selfAddress: string | null;
  onSave: (machine: Machine) => void;
  onUpdateEndpoint: (hostId: string, newAddress: string, displayName: string) => void;
  onClose: () => void;
}) {
  const [input, setInput] = useState(() => initialPairing?.address ?? '');
  const [expectedPairing, setExpectedPairing] = useState<PairingPayload | null>(initialPairing);
  const [checking, setChecking] = useState(false);
  const [verified, setVerified] = useState<VerifiedState | null>(null);
  const [failure, setFailure] = useState<(Failure & {address: string}) | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<'cmd' | 'install' | 'json' | false>(false);
  const abortRef = useRef<AbortController | null>(null);
  const cliCommand = `homebase allow ${location.origin}`;
  const installCommand = `curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash -s -- --fleet ${location.origin}`;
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

  useEffect(() => () => abortRef.current?.abort(), []);

  const verifyAddress = useCallback(async (address: string, pairing: PairingPayload | null) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setFailure(null);
    setVerified(null);
    setError('');
    setCopied(false);

    const check = validateFleetAddress(address, location.hostname, location.port || null);
    if (!check.ok) {
      setError(check.error);
      return;
    }

    setChecking(true);
    const result = await lookupIdentity(check.address, controller.signal);
    if (controller.signal.aborted) return;

    let resolvedSelfId = selfHostId;
    if (result.state === 'verified' && resolvedSelfId === null) {
      const selfRes = await lookupIdentity(null, controller.signal);
      if (controller.signal.aborted) return;
      if (selfRes.state === 'verified') resolvedSelfId = selfRes.identity.hostId;
    }

    setChecking(false);
    if (result.state !== 'verified') {
      setFailure({...result, address: check.address});
      return;
    }

    if (pairing && result.identity.hostId !== pairing.hostId) {
      setError(
        `Host ID mismatch: pairing expected ${pairing.hostId.slice(0, 8)}, ` +
        `but ${check.address} answered as ${result.identity.hostId.slice(0, 8)}. ` +
        'Regenerate the pairing code on that machine before adding it.',
      );
      return;
    }

    if (check.address === selfAddress || (resolvedSelfId !== null && result.identity.hostId === resolvedSelfId)) {
      setError('This machine is already shown at the top of the list.');
      return;
    }

    const sameAddress = existingMachines.find(m => m.address === check.address);
    if (sameAddress) {
      setError(sameAddress.hostId === result.identity.hostId
        ? 'Already added.'
        : 'Another saved machine already uses this address.');
      return;
    }

    const sameHost = existingMachines.find(m => m.hostId === result.identity.hostId);
    if (sameHost) {
      setVerified({address: check.address, ...result.identity, endpointMoveFrom: sameHost.address});
      return;
    }

    setVerified({address: check.address, ...result.identity});
  }, [existingMachines, selfAddress, selfHostId]);

  useEffect(() => {
    if (initialPairing) {
      void verifyAddress(initialPairing.address, initialPairing);
    }
  }, [initialPairing, verifyAddress]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking) return;
    setError('');
    if (verified) {
      try {
        if (verified.endpointMoveFrom) {
          onUpdateEndpoint(verified.hostId, verified.address, verified.displayName);
        } else {
          onSave({
            address: verified.address,
            hostId: verified.hostId,
            displayName: verified.displayName,
            label: null,
            addedAt: Date.now(),
          });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save machine');
      }
      return;
    }

    const trimmed = input.trim();
    const parsedPairing = parsePairingInput(trimmed);
    if (parsedPairing !== null) {
      if (!parsedPairing.ok) {
        setError(parsedPairing.error);
        return;
      }
      setExpectedPairing(parsedPairing.pairing);
      setInput(parsedPairing.pairing.address);
      await verifyAddress(parsedPairing.pairing.address, parsedPairing.pairing);
      return;
    }

    await verifyAddress(trimmed, expectedPairing);
  }

  function copy(kind: 'cmd' | 'install' | 'json', text: string) {
    void navigator.clipboard?.writeText(text).then(() => setCopied(kind), () => {});
  }

  return <form className="add-form" onSubmit={submit}>
    <label htmlFor="fleet-address">Machine name</label>
    {expectedPairing && <p className="pairing-banner">
      Connecting <strong>{expectedPairing.displayName}</strong> · ID <code>{expectedPairing.hostId.slice(0, 8)}</code>
    </p>}
    <input id="fleet-address" type="text" autoFocus inputMode="url" enterKeyHint="go" autoCapitalize="none"
      autoComplete="off" autoCorrect="off" spellCheck={false}
      aria-describedby="fleet-address-help fleet-address-status" aria-invalid={Boolean(error || failure)}
      placeholder="e.g. nas or laptop" value={input} disabled={checking} onChange={event => {
        setInput(event.target.value);
        setExpectedPairing(null);
        setVerified(null);
        setFailure(null);
        setError('');
        setCopied(false);
      }} />
    <p id="fleet-address-help" className="field-help">
      Enter your computer’s name on Tailscale (like <code>nas</code>), or paste a pairing link.
    </p>
    <div id="fleet-address-status" aria-live="polite">
      {verified && !verified.endpointMoveFrom && <p className="verified">
        <CheckIcon /> Found <strong>{verified.displayName}</strong> · ID <code>{verified.hostId.slice(0, 8)}</code>
      </p>}
      {verified?.endpointMoveFrom && <p className="verified">
        <CheckIcon /> Same machine <strong>{verified.displayName}</strong> moved from <code>{verified.endpointMoveFrom}</code>
      </p>}
      {error && <p className="form-error">{error}</p>}
      {failure?.state === 'cant-reach' && <>
        <p className="form-error">Couldn’t connect to {failure.address.split('.')[0]} yet.</p>
        <div className="quick-connect-box">
          <p>Tap below to open <strong>{failure.address.split('.')[0]}</strong> and approve this Fleet page in one tap — no terminal needed.</p>
          <a className="button primary connect-link" href={buildAllowLink(failure.address, location.origin)}>
            Connect {failure.address.split('.')[0]} →
          </a>
        </div>
        <details className="advanced-box">
          <summary>Advanced: terminal or manual setup</summary>
          <p className="field-help">Installing or upgrading on a new Linux machine? Run once:</p>
          <div className="origin-entry">
            <code>{installCommand}</code>
            {typeof navigator.clipboard?.writeText === 'function' &&
              <button type="button" className="text-button" onClick={() => copy('install', installCommand)}>{copied === 'install' ? 'Copied' : 'Copy'}</button>}
          </div>
          <p className="field-help">Already installed? Run via SSH:</p>
          <div className="origin-entry">
            <code>{cliCommand}</code>
            {typeof navigator.clipboard?.writeText === 'function' &&
              <button type="button" className="text-button" onClick={() => copy('cmd', cliCommand)}>{copied === 'cmd' ? 'Copied' : 'Copy'}</button>}
          </div>
          <p className="field-help">Or add to config.json:</p>
          <div className="origin-entry">
            <code>{snippet}</code>
            {typeof navigator.clipboard?.writeText === 'function' &&
              <button type="button" className="text-button" onClick={() => copy('json', snippet)}>{copied === 'json' ? 'Copied' : 'Copy'}</button>}
          </div>
        </details>
      </>}
      {failure?.state === 'not-authorized' && <p className="form-error">No access: {failureNote(failure)}</p>}
      {failure?.state === 'not-compatible' && <p className="form-error">Not compatible (HTTP {failure.status}): {failureNote(failure)}</p>}
    </div>
    <div className="form-actions">
      <button className="button primary" disabled={checking || !input.trim()}>
        {verified
          ? verified.endpointMoveFrom
            ? 'Update address'
            : `Add ${verified.displayName}`
          : checking ? 'Checking…' : 'Verify'}
      </button>
      <button type="button" className="text-button" onClick={onClose}>Cancel</button>
    </div>
  </form>;
}
