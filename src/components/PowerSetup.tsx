import {useEffect, useRef, useState} from 'react';
import {Lock, ShieldCheck} from 'lucide-react';
import {toast} from 'sonner';
import {Dialog, DialogContent, DialogDescription, DialogTitle, SetupCommand} from './ui';

export type SetupState = {
  username: string;
  retryAfter: number;
  power: {installed: boolean; outdated: string[]; ready: boolean};
  tailscale: {installed: boolean; loggedIn: boolean; host: string | null; login: string | null; serveConfigured: boolean; origin: string | null; port: number; ready: boolean; error: string | null};
  fleet: {origins: string[]; endpoint: string | null; pairingUrl: string | null};
};

let cachedHostId: string | null = null;
export async function getHostId(): Promise<string> {
  if (cachedHostId) return cachedHostId;
  const r = await fetch('/api/v1/identity', {cache: 'no-store'});
  if (!r.ok) throw Error('Could not verify host identity');
  const j = await r.json() as {hostId?: string};
  if (!j.hostId) throw Error('Host identity unavailable');
  cachedHostId = j.hostId;
  return j.hostId;
}

export async function runSetupAction(token: string, action: 'power' | 'tailscale', password: string): Promise<SetupState> {
  const hostId = await getHostId();
  const r = await fetch('/api/v1/setup', {
    method: 'POST',
    cache: 'no-store',
    headers: {'Content-Type': 'application/json', 'X-Server-Token': token, 'X-Homebase-Host': hostId},
    body: JSON.stringify({action, password}),
  });
  const j = await r.json().catch(() => null) as {data?: SetupState; error?: {message?: string}} | null;
  if (!r.ok || !j?.data) throw Error(j?.error?.message || `Setup failed (HTTP ${r.status})`);
  return j.data;
}

export function SetupPasswordDialog({open, action, user, retryAfter = 0, token, onClose, onDone}: {
  open: boolean;
  action: 'power' | 'tailscale';
  user?: string;
  retryAfter?: number;
  token?: string;
  onClose: () => void;
  onDone: (next: SetupState) => void;
}) {
  const [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) { setPassword(''); setError(''); } }, [open, action]);
  useEffect(() => { if (error && !busy) input.current?.focus(); }, [error, busy]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !password) return;
    setBusy(true); setError('');
    try {
      const next = await runSetupAction(token, action, password);
      setPassword('');
      onDone(next);
      onClose();
    } catch (err) {
      setPassword('');
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const isPower = action === 'power';
  return <Dialog open={open} onOpenChange={o => { if (!o && !busy) onClose(); }}><DialogContent>
    <DialogTitle>{isPower ? 'Enable server controls' : 'Enable private phone access'}</DialogTitle>
    <DialogDescription asChild><div className="confirm-body">
      {isPower
        ? <p>Lets Homebase manage sleep schedules, restart services, check drive health, and restart or shut down this computer.</p>
        : <p>Turns on private phone access over Tailscale right now — no terminal commands or restart needed.</p>}
    </div></DialogDescription>
    <form className="dialog-form" onSubmit={submit}>
      <label htmlFor="setup-password">Password for <span className="mono">{user || 'this computer'}</span></label>
      <input ref={input} id="setup-password" type="password" autoComplete="current-password" autoFocus
        value={password} onChange={e => { setPassword(e.target.value); setError(''); }} disabled={busy}
        aria-invalid={!!error} aria-describedby="setup-password-help" />
      <p id="setup-password-help" className={error ? 'form-help form-error' : 'form-help'} aria-live="assertive">
        {error || (retryAfter ? `Too many wrong passwords. Try again in ${Math.ceil(retryAfter / 60)} min.` : null) || 'Your login password on this computer. Checked once and never saved.'}
      </p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="button primary" disabled={busy || !password}>
          {busy ? 'Setting up…' : isPower ? 'Enable controls' : 'Enable phone access'}
        </button>
      </div>
    </form>
  </DialogContent></Dialog>;
}

export function PowerSetupNotice({token, title, text, command, onDone}: {
  token?: string;
  title: string;
  text: string;
  command?: string;
  onDone?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [meta, setMeta] = useState<{user?: string; retryAfter?: number}>({});

  const openDialog = () => {
    setOpen(true);
    void fetch('/api/v1/setup', {cache: 'no-store'})
      .then(r => r.ok ? r.json().catch(() => null) : null)
      .then((j: {data?: SetupState} | null) => {
        if (j?.data) setMeta({user: j.data.username, retryAfter: j.data.retryAfter});
      })
      .catch(() => {});
  };

  return <div className="setup-notice">
    <ShieldCheck size={20} />
    <div>
      <strong>{title}</strong>
      <p>{text}</p>
      <button type="button" className="button primary small" disabled={!token} onClick={openDialog}>
        <Lock size={13} /> Set up with password
      </button>
      {command && <details className="advanced-box">
        <summary>Advanced: set up from a terminal instead</summary>
        <SetupCommand command={command} />
      </details>}
    </div>
    <SetupPasswordDialog
      open={open}
      action="power"
      user={meta.user}
      retryAfter={meta.retryAfter}
      token={token}
      onClose={() => setOpen(false)}
      onDone={() => {
        toast.success('Server controls are ready');
        onDone?.();
      }}
    />
  </div>;
}
