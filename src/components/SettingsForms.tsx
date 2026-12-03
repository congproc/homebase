import {useEffect, useRef, useState} from 'react';
import type {FormEvent, ReactNode} from 'react';
import {BarChart3, Box, Gauge, Monitor, Plug, Radar, Terminal, Zap} from 'lucide-react';
import {RadioGroup} from 'radix-ui';
import {toast} from 'sonner';
import type {FeatureId} from '../lib/types';
import {Panel} from './panels';
import {getHostId} from './PowerSetup';
import {Dialog, DialogContent, DialogDescription, DialogTitle, Switch, useConfirm} from './ui';

type FeatureOverride = boolean | null;
type TariffPreset = 'evn' | 'flat' | 'custom' | 'none';
type PlugCredentials = {host: string; email: string; password?: string};
type EnergySettings = {
  plug: Omit<PlugCredentials, 'password'> & {hasPassword: boolean} | null;
  tariff: {preset: TariffPreset; pricePerKwh: number | null; currency: string; vat: number | null};
  householdKwh: number;
};

export type Settings = {
  general: {displayName: string | null; hostname: string};
  energy: EnergySettings;
  features: Record<FeatureId, FeatureOverride>;
  discovery: {enabled: boolean};
  restart: {supported: boolean};
};

type EnergySave = {
  section: 'energy';
  plug: PlugCredentials | null;
  tariff: {preset: TariffPreset; pricePerKwh?: number; currency?: string; vat?: number};
  householdKwh: number;
};

type SaveBody = EnergySave
  | {section: 'general'; displayName: string}
  | {section: 'features'; overrides: Partial<Settings['features']>}
  | {section: 'discovery'; enabled: boolean};

type SaveResult = {saved: true; restarting: boolean; unchanged?: boolean; settings: Settings};
type PlugTestResult = {ok: true; model: string; name: string | null};
type SettingsResult = {settings?: Settings; forbidden?: boolean; unsupported?: boolean; error?: string};

const SETTINGS_URL = '/api/v1/settings';
export const OWNER_ONLY_SETTINGS = 'Only the owner of this computer can change settings.';
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

async function readData<T>(response: Response, fallback: string): Promise<T> {
  const envelope = await response.json().catch(() => null) as {data?: T; error?: {message?: string}} | null;
  if (!response.ok || !envelope?.data) throw Error(envelope?.error?.message || `${fallback} (HTTP ${response.status})`);
  return envelope.data;
}

export function useSettings(enabled = true) {
  const [result, setResult] = useState<SettingsResult>({});
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setResult({});
      return;
    }
    const controller = new AbortController();

    async function load() {
      try {
        const response = await fetch(SETTINGS_URL, {cache: 'no-store', signal: controller.signal});
        if (response.status === 403) {
          if (!controller.signal.aborted) setResult({forbidden: true});
          return;
        }
        if (response.status === 404) {
          if (!controller.signal.aborted) setResult({unsupported: true});
          return;
        }
        const settings = await readData<Settings>(response, 'Could not load settings');
        if (!controller.signal.aborted) setResult({settings});
      } catch (error) {
        if (!controller.signal.aborted) setResult({error: message(error, 'Could not load settings')});
      }
    }

    void load();
    return () => controller.abort();
  }, [enabled, revision]);

  return {
    ...result,
    reload: () => { setResult({}); setRevision(current => current + 1); },
    setSettings: (settings: Settings) => setResult({settings}),
  };
}

async function postSettings<T>(token: string, body: object, fallback: string): Promise<T> {
  const hostId = await getHostId();
  const response = await fetch(SETTINGS_URL, {
    method: 'POST',
    cache: 'no-store',
    headers: {'Content-Type': 'application/json', 'X-Server-Token': token, 'X-Homebase-Host': hostId},
    body: JSON.stringify(body),
  });
  return readData<T>(response, fallback);
}

export function saveSettings(token: string, body: SaveBody) {
  return postSettings<SaveResult>(token, {...body, action: 'save'}, 'Could not save settings');
}

export function testPlug(token: string, body: PlugCredentials) {
  return postSettings<PlugTestResult>(token, {...body, action: 'test-plug'}, 'Could not test the connection');
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function waitForRestart(): Promise<boolean> {
  const deadline = performance.now() + 30000;
  await wait(1500);
  while (performance.now() < deadline) {
    const started = performance.now();
    try {
      const response = await fetch('/api/v1/identity', {
        cache: 'no-store',
        signal: AbortSignal.timeout(Math.min(1000, Math.ceil(deadline - started))),
      });
      if (response.ok) {
        const identity = await response.json() as {hostId?: string};
        if (identity?.hostId) return true;
      }
    } catch {
      // Homebase can be unreachable while it restarts.
    }
    const delay = Math.min(started + 1000, deadline) - performance.now();
    if (delay > 0) await wait(delay);
  }
  return false;
}

async function applySavedSettings({restarting, unchanged}: SaveResult) {
  if (unchanged) {
    toast('Nothing changed');
    return;
  }
  if (!restarting) {
    toast.success('Saved. Restart Homebase to apply.');
    return;
  }
  const id = toast.loading('Applying… Homebase restarts in a few seconds');
  if (await waitForRestart()) {
    toast.success('Settings applied', {id});
    window.location.reload();
  } else {
    toast.error('Settings saved. Homebase is taking longer to restart. Refresh when it’s back.', {id});
  }
}

const TARIFF_OPTIONS: {value: Exclude<TariffPreset, 'custom'>; label: string}[] = [
  {value: 'evn', label: 'Vietnam EVN tiers'},
  {value: 'flat', label: 'Fixed price'},
  {value: 'none', label: "Don't show cost"},
];

const FEATURE_OPTIONS = [
  {value: 'auto', label: 'Auto', override: null},
  {value: 'show', label: 'Show', override: true},
  {value: 'hide', label: 'Hide', override: false},
];

const FEATURE_ROWS = [
  {id: 'docker', label: 'Containers', icon: Box},
  {id: 'tmux', label: 'Terminal workspaces', icon: Terminal},
  {id: 'ai', label: 'AI tools', icon: Zap},
  {id: 'traffic', label: 'Site traffic', icon: BarChart3},
  {id: 'energy', label: 'Power monitor', icon: Plug},
  {id: 'gpu', label: 'Graphics card', icon: Gauge},
] as const;

function SegmentedSetting({label, value, options, onChange, disabled, small}: {
  label: string;
  value: string;
  options: readonly {value: string; label: string}[];
  onChange: (value: string) => void;
  disabled?: boolean;
  small?: boolean;
}) {
  return <RadioGroup.Root className={`segmented settings-options${small ? ' small' : ''}`} aria-label={label}
    value={value} onValueChange={onChange} disabled={disabled}>
    {options.map(option => <RadioGroup.Item key={option.value} type="button" value={option.value}
      className={option.value === value ? 'selected' : undefined}>{option.label}</RadioGroup.Item>)}
  </RadioGroup.Root>;
}

function energyBody(plug: PlugCredentials | null, tariff: EnergySettings['tariff'], householdKwh: number): EnergySave {
  const {preset, pricePerKwh, currency, vat} = tariff;
  return {
    section: 'energy', plug, householdKwh,
    tariff: {
      preset,
      ...(preset === 'flat' && pricePerKwh != null ? {pricePerKwh, currency} : {}),
      ...(vat != null ? {vat} : {}),
    },
  };
}

export function PlugDialog({open, onClose, token, settings, onSaved, loadStatus}: {
  open: boolean;
  onClose: () => void;
  token?: string;
  settings?: Settings;
  onSaved: (settings: Settings) => void;
  loadStatus?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  function close() {
    if (!busy) onClose();
  }

  async function save(body: EnergySave) {
    if (!token) return;
    const result = await saveSettings(token, body);
    onSaved(result.settings);
    await applySavedSettings(result);
    onClose();
  }

  return <Dialog open={open} onOpenChange={next => { if (!next) close(); }}>
    <DialogContent className="settings-dialog" showCloseButton={!busy}
      onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
      onCloseAutoFocus={event => {
        if (opener.current?.isConnected) {
          event.preventDefault();
          opener.current.focus();
        }
      }}>
      <DialogTitle>Smart plug &amp; electricity price</DialogTitle>
      <DialogDescription>Connect a Tapo plug to measure power use and estimate electricity costs.</DialogDescription>
      {open && (settings
        ? <PlugForm energy={settings.energy} token={token} onSave={save} onClose={close}
          busy={busy} setBusy={setBusy} />
        : <div className="settings-load" aria-live="polite">{loadStatus ?? 'Loading settings…'}</div>)}
    </DialogContent>
  </Dialog>;
}

function PlugForm({energy, token, onSave, onClose, busy, setBusy}: {
  energy: EnergySettings;
  token?: string;
  onSave: (body: EnergySave) => Promise<void>;
  onClose: () => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const confirm = useConfirm();
  const [host, setHost] = useState(energy.plug?.host ?? '');
  const [email, setEmail] = useState(energy.plug?.email ?? '');
  const [password, setPassword] = useState('');
  const [preset, setPreset] = useState(energy.tariff.preset);
  const [price, setPrice] = useState(energy.tariff.pricePerKwh?.toString() ?? '');
  const [currency, setCurrency] = useState(energy.tariff.currency);
  const [vat, setVat] = useState(energy.tariff.vat == null ? '' : String(Number((energy.tariff.vat * 100).toPrecision(15))));
  const [household, setHousehold] = useState(String(energy.householdKwh));
  const [testResult, setTestResult] = useState<{text: string; failed?: boolean}>();
  const [error, setError] = useState('');
  const hostInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const storedPassword = !!energy.plug?.hasPassword && host === energy.plug.host && email === energy.plug.email;
  const credentials = {host, email, ...(password ? {password} : {})};

  async function runTest() {
    if (!token || busy || !hostInput.current?.reportValidity() || !emailInput.current?.reportValidity()) return;
    if (!password && !storedPassword) {
      setTestResult({text: 'Enter the Tapo password to test these connection details.', failed: true});
      passwordInput.current?.focus();
      return;
    }
    setBusy(true);
    setTestResult({text: 'Testing connection…'});
    try {
      const result = await testPlug(token, credentials);
      setTestResult({text: `Found Tapo ${result.model}`});
    } catch (error) {
      setTestResult({text: message(error, 'Could not test the connection'), failed: true});
    } finally {
      setBusy(false);
    }
  }

  async function submit(body: EnergySave) {
    setBusy(true);
    setError('');
    setPassword('');
    setTestResult(undefined);
    try {
      await onSave(body);
    } catch (error) {
      setError(message(error, 'Could not save settings'));
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || busy) return;
    if ((host || email) && !password && !storedPassword) {
      setError('Enter the Tapo password for this plug.');
      passwordInput.current?.focus();
      return;
    }
    const pricePerKwh = price ? Number(price) : null;
    if (preset === 'flat' && !(pricePerKwh != null && pricePerKwh > 0 && pricePerKwh < 1e7)) {
      setError('Enter a price greater than 0 and below 10,000,000.');
      return;
    }
    const tariff = {preset, pricePerKwh, currency, vat: vat ? Number(vat) / 100 : null};
    void submit(energyBody(credentials, tariff, Number(household)));
  }

  async function disconnect() {
    if (!token || busy) return;
    if (await confirm({
      title: 'Disconnect smart plug?',
      body: 'Homebase will stop reading power use from this plug.',
      confirm: 'Disconnect plug',
      destructive: true,
    })) {
      await submit(energyBody(null, energy.tariff, energy.householdKwh));
    }
  }

  return <form className="dialog-form settings-form" onSubmit={save}>
    <fieldset className="settings-fields" disabled={!token || busy}>
      <div className="settings-grid">
        <label>Plug IP address
          <input ref={hostInput} value={host} onChange={event => { setHost(event.target.value.trim()); setTestResult(undefined); }}
            placeholder="192.168.1.54" maxLength={253} pattern={'[A-Za-z0-9.\\-]{1,253}'} required />
        </label>
        <label>Tapo account email
          <input ref={emailInput} value={email} onChange={event => { setEmail(event.target.value.trim()); setTestResult(undefined); }}
            inputMode="email" autoComplete="off" minLength={3} maxLength={254} pattern=".*@.*" required />
        </label>
      </div>
      <label>Tapo password
        <input ref={passwordInput} type="password" autoComplete="new-password" value={password}
          placeholder={energy.plug?.hasPassword ? 'Saved — leave blank to keep' : undefined}
          onChange={event => { setPassword(event.target.value); setTestResult(undefined); }}
          maxLength={256} required={!energy.plug?.hasPassword} />
      </label>
      <p className="form-help">Turn on Third-Party Compatibility in the Tapo app (Me → Third-Party Services).</p>
      <div className="settings-test">
        <button type="button" className="button small" onClick={runTest}>Test connection</button>
        <span aria-live="polite" className={`form-help${testResult?.failed ? ' form-error' : ''}`}>{testResult?.text}</span>
      </div>
    </fieldset>
    <fieldset className="settings-fields settings-price" disabled={!token || busy}>
      <legend>Electricity price</legend>
      <SegmentedSetting label="Electricity price" value={preset} options={TARIFF_OPTIONS} disabled={!token || busy}
        onChange={value => { const option = TARIFF_OPTIONS.find(option => option.value === value); if (option) setPreset(option.value); }} />
      {preset === 'custom' && <p className="form-help">Using custom tiers from your settings file</p>}
      <div className="settings-grid">
        {preset === 'flat' && <>
          <label>Price per kWh
            <input type="number" step="any" required value={price} onChange={event => setPrice(event.target.value)} />
          </label>
          <label>Currency
            <input value={currency} onChange={event => setCurrency(event.target.value)} maxLength={8} pattern="[A-Za-z₫$€£¥ ]{0,8}" />
          </label>
        </>}
        <label>VAT %
          <input type="number" min={0} max={100} step="any" value={vat} onChange={event => setVat(event.target.value)} />
        </label>
        <label>Other household use (kWh/month)
          <input type="number" min={0} max={100000} step="any" value={household} aria-describedby="settings-household-help"
            onChange={event => setHousehold(event.target.value)} />
        </label>
      </div>
      <p id="settings-household-help" className="form-help">Used to price the server's share on tiered tariffs. Leave 0 if unsure.</p>
    </fieldset>
    {error && <p className="form-help form-error" role="alert">{error}</p>}
    <div className="dialog-actions settings-actions">
      {energy.plug && <button type="button" className="button danger-outline" disabled={!token || busy} onClick={disconnect}>Disconnect plug</button>}
      <button type="button" className="button" disabled={busy} onClick={onClose}>Cancel</button>
      <button type="submit" className="button primary" disabled={!token || busy}>Save</button>
    </div>
  </form>;
}

export function SettingsPanel({token}: {token?: string}) {
  const {settings, forbidden, error, reload, setSettings, unsupported} = useSettings();
  const [name, setName] = useState<string | null>(null);
  const [plugOpen, setPlugOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [overrides, setOverrides] = useState<Partial<Settings['features']>>({});
  const renameButton = useRef<HTMLButtonElement>(null);
  const renamed = useRef(false);

  useEffect(() => {
    if (name === null && !busy && renamed.current) {
      renameButton.current?.focus();
      renamed.current = false;
    }
  }, [name, busy]);

  async function save(body: SaveBody) {
    if (!token || busy) return;
    setBusy(true);
    try {
      const result = await saveSettings(token, body);
      setSettings(result.settings);
      if (body.section === 'general') setName(null);
      if (body.section === 'features') setOverrides({});
      await applySavedSettings(result);
    } catch (error) {
      toast.error(message(error, 'Could not save settings'));
    } finally {
      setBusy(false);
    }
  }

  if (unsupported) return null;
  if (forbidden) return <Panel title="Settings"><p className="feature-foot">{OWNER_ONLY_SETTINGS}</p></Panel>;
  if (!settings) return <Panel title="Settings">
    <div className="feature-foot" aria-live="polite">
      {error ? <>{error} <button type="button" className="text-button" onClick={reload}>Try again</button></> : 'Loading settings…'}
    </div>
  </Panel>;

  const disabled = !token || busy;
  const {general, energy, discovery, features} = settings;
  return <Panel title="Settings" sub="Changes apply in a few seconds — no files to edit">
    <div className="feature-list settings-list">
      <div className="feature-row settings-row">
        <span className="feature-icon"><Monitor size={16} aria-hidden="true" /></span>
        <div><strong>Computer name</strong><small>{general.displayName ?? general.hostname}</small></div>
        {name === null
          ? <button ref={renameButton} type="button" className="button small" disabled={disabled}
            onClick={() => { renamed.current = true; setName(general.displayName ?? ''); }}>Rename</button>
          : <form className="dialog-form settings-rename" onSubmit={event => {
            event.preventDefault();
            void save({section: 'general', displayName: name});
          }}>
            <input aria-label="Computer name" maxLength={64} placeholder={general.hostname} value={name}
              onChange={event => setName(event.target.value)} autoFocus disabled={disabled} />
            <button type="submit" className="button small primary" disabled={disabled}>Save</button>
            <button type="button" className="button small" disabled={busy} onClick={() => setName(null)}>Cancel</button>
          </form>}
      </div>
      <div className="feature-row settings-row">
        <span className="feature-icon"><Plug size={16} aria-hidden="true" /></span>
        <div><strong>Smart plug</strong><small>{energy.plug ? `Connected · ${energy.plug.host}` : 'Not connected'}</small></div>
        <button type="button" className="button small" disabled={disabled} onClick={() => setPlugOpen(true)}>{energy.plug ? 'Edit' : 'Connect'}</button>
      </div>
      <div className="feature-row settings-row">
        <span className="feature-icon"><Radar size={16} aria-hidden="true" /></span>
        <div><strong>Find nearby computers</strong><small id="settings-discovery-help">Lets Fleet list your other computers on Tailscale</small></div>
        <Switch aria-label="Find nearby computers" aria-describedby="settings-discovery-help" checked={discovery.enabled}
          disabled={disabled} onCheckedChange={enabled => void save({section: 'discovery', enabled})} />
      </div>
    </div>
    <section aria-labelledby="settings-features-title">
      <h3 className="settings-features-title" id="settings-features-title">Features</h3>
      <div className="feature-list settings-list">
        {FEATURE_ROWS.map(({id, label, icon: Icon}) => {
          const override = overrides[id] === undefined ? features[id] : overrides[id];
          const value = FEATURE_OPTIONS.find(option => option.override === override)?.value ?? 'auto';
          return <div className="feature-row settings-row" key={id}>
            <span className="feature-icon"><Icon size={16} aria-hidden="true" /></span>
            <div><strong>{label}</strong></div>
            <SegmentedSetting small label={label} value={value} options={FEATURE_OPTIONS} disabled={disabled}
              onChange={value => {
                const option = FEATURE_OPTIONS.find(option => option.value === value);
                if (!option) return;
                setOverrides(current => {
                  const next = {...current};
                  if (option.override === features[id]) delete next[id];
                  else next[id] = option.override;
                  return next;
                });
              }} />
          </div>;
        })}
      </div>
      <div className="settings-feature-actions">
        <button type="button" className="button small primary" disabled={disabled || !Object.keys(overrides).length}
          onClick={() => void save({section: 'features', overrides})}>Save features</button>
      </div>
    </section>
    <PlugDialog open={plugOpen} onClose={() => setPlugOpen(false)} token={token} settings={settings}
      onSaved={setSettings} />
  </Panel>;
}
