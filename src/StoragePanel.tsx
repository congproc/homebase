import {AlertTriangle, HardDrive, ShieldCheck, Thermometer} from 'lucide-react';
import {SetupCommand} from './components/ui';
import {Empty, Panel, Skeleton} from './components/panels';
import {AreaChart} from './components/charts';
import UsagePanel from './UsagePanel';
import {bytes, diskHealth, levelColor, levelFor, rate} from './lib/format';
import type {Disk, DiskSmart, Status} from './lib/types';

const TRANSPORT: Record<string, string> = {nvme: 'NVMe', sata: 'SATA', sas: 'SAS', usb: 'USB', ata: 'ATA', mmc: 'MMC', virtio: 'VirtIO', scsi: 'SCSI'};
const dec = (v: number) => v >= 1e12 ? `${+(v / 1e12).toFixed(2)} TB` : `${Math.round(v / 1e9)} GB`;
const hrs = (h: number) => h >= 8760 ? `${(h / 8760).toFixed(1)} years` : h >= 48 ? `${Math.round(h / 24)} days` : `${h} h`;
const cnt = (v?: number | null) => v == null ? '—' : v.toLocaleString();

function SmartBadge({s}: {s: DiskSmart | null}) {
  const [cls, txt] = !s ? ['muted', 'Checking…'] : s.state === 'standby' ? ['muted', 'Sleeping'] : s.state !== 'ok' ? ['muted', 'Health unavailable']
    : s.level === 'critical' ? ['failed', 'Failing'] : s.level === 'warn' ? ['warn', 'Check drive'] : ['green', 'Healthy'];
  return <span className={`status ${cls}`}><i />{txt}</span>;
}

function DrivePanel({d}: {d: Disk}) {
  const h = diskHealth(d), hist = d.history || [], times = hist.map(p => p.at), s = d.smart?.state === 'ok' ? d.smart : null;
  const tempL = h.reasons.some(r => r.includes('°C')) ? h.level : 'ok';
  const metrics: [string, React.ReactNode, string?][] = [
    ['Temperature', d.temperature != null ? `${d.temperature.toFixed(0)}°C` : '—', d.sensors.length > 1 ? d.sensors.map(x => `${x.label}: ${x.value}°C`).join('\n') : d.tempCrit ? `Critical at ${d.tempCrit.toFixed(0)}°C` : undefined],
    ['Read', rate(d.io.read), `${d.io.readIops.toFixed(0)} operations/s`],
    ['Write', rate(d.io.write), `${d.io.writeIops.toFixed(0)} operations/s`],
    ['Busy', `${d.io.util}%`, 'Share of time the drive had requests in flight'],
    ['Life left', s?.life != null ? `${s.life}%` : '—', 'Manufacturer wear estimate (100% = new)'],
    ['Power-on', s?.powerOnHours != null ? hrs(s.powerOnHours) : s?.powerOnRaw != null ? 'Not reliable' : '—', s?.powerOnRaw != null ? `Drive firmware reports ${s.powerOnRaw.toLocaleString()} h, which is impossible` : undefined],
  ];
  const sub = [`${d.transport ? (TRANSPORT[d.transport] || d.transport.toUpperCase()) + ' ' : ''}${d.kind}`, dec(d.size)].filter(Boolean).join(' · ');
  const techSub = [d.path, d.link, d.firmware && `firmware ${d.firmware}`, d.serial && `S/N ${d.serial}`].filter(Boolean).join(' · ');
  const series = [{label: 'Read', color: 'var(--sky)', values: hist.map(p => p.read)}, {label: 'Write', color: 'var(--pink)', values: hist.map(p => p.write)}];
  const sm = d.smart;
  const smartRows: [string, React.ReactNode][] = s ? [
    ['Overall assessment', s.passed == null ? '—' : s.passed ? 'Passed' : <span style={{color: 'var(--red)'}}>Failed</span>],
    ['Power-on time', s.powerOnHours != null ? `${hrs(s.powerOnHours)} (${s.powerOnHours.toLocaleString()} h)` : s.powerOnRaw != null ? <span title="This drive's firmware reports an impossible power-on counter">Not reliable (drive reports {s.powerOnRaw.toLocaleString()} h)</span> : '—'],
    ['Power cycles', cnt(s.powerCycles)], ['Unsafe shutdowns', cnt(s.unsafeShutdowns)],
    ...([['Available spare', s.availableSpare != null ? `${s.availableSpare}%` : null], ['Media errors', s.mediaErrors != null ? cnt(s.mediaErrors) : null], ['Error log entries', s.errorLog != null ? cnt(s.errorLog) : null],
      ['Reallocated sectors', s.reallocated != null ? cnt(s.reallocated) : null], ['Pending sectors', s.pending != null ? cnt(s.pending) : null], ['Uncorrectable sectors', s.uncorrectable != null ? cnt(s.uncorrectable) : null],
      ['Interface CRC errors', s.crcErrors != null ? cnt(s.crcErrors) : null], ['Lifetime read', s.read != null ? bytes(s.read) : null], ['Lifetime written', s.written != null ? bytes(s.written) : null],
      ['Interface speed', s.interfaceSpeed || null], ['Rotation rate', s.rotationRate ? `${s.rotationRate} rpm` : null]] as [string, string | null][]).filter(([, v]) => v != null) as [string, string][],
  ] : [];
  return <div id={`disk-${d.name}`} className="drive-anchor"><Panel title={d.model || d.name} sub={<span title={techSub}>{sub}</span>} className="gpu-panel drive-panel" action={<SmartBadge s={sm} />}>
    {h.level !== 'ok' && <div className="gpu-note" style={h.level === 'critical' ? {background: 'var(--red-bg)', color: 'var(--red)'} : undefined}><AlertTriangle size={14} />{h.reasons.join(' · ')}</div>}
    <div className="gpu-metrics">{metrics.map(([k, v, tip]) => <div key={k} title={tip}><small>{k}</small><strong style={k === 'Temperature' && tempL !== 'ok' ? {color: levelColor[tempL]} : undefined}>{v}</strong></div>)}</div>
    {hist.length > 1 && <div className="gpu-temp-chart"><AreaChart series={series} times={times} format={rate} floor={1024} height={130} />
      <div className="chart-legend">{series.map(c => <span key={c.label}><i style={{background: c.color}} />{c.label}</span>)}{d.totals && <span className="dim">Since boot: {bytes(d.totals.read)} read · {bytes(d.totals.written)} written</span>}</div></div>}
    {sm?.state === 'standby' && <p className="dim drive-note">This drive is sleeping; health will update automatically when it wakes up.</p>}
    {sm?.state === 'error' && <p className="dim drive-note">Drive health could not be read: {sm.error}</p>}
    <details className="details-box" open={h.level !== 'ok' || undefined}>
      <summary>Partitions &amp; technical health details</summary>
      {techSub && <p className="dim" style={{fontSize: 12, margin: '0 0 10px'}}>{techSub}</p>}
      <div className="drive-section"><h4>Partitions</h4>
        {d.volumes.length ? <div className="volume-list">{d.volumes.map(v => {
          const l = levelFor(v.percent ?? 0, 80, 92);
          return <div key={v.name} style={{paddingLeft: v.depth * 14}}><span className="mono">{v.name}</span>
            <span className="dim">{[v.fstype, v.label && `“${v.label}”`, v.type !== 'part' && v.type].filter(Boolean).join(' · ') || 'unformatted'}</span>
            <span className="mono vol-mount">{v.mounts.join(', ') || <span className="dim">not mounted</span>}</span>
            {v.total ? <span className="vol-usage"><span className="meter small"><span style={{width: `${v.percent}%`, background: l === 'ok' ? 'var(--amber)' : levelColor[l]}} /></span>{bytes(v.used)} / {bytes(v.total)}</span> : <span className="vol-usage dim">{bytes(v.size)}</span>}</div>;
        })}</div> : <p className="dim drive-note">No partitions.</p>}
      </div>
      {s && <div className="drive-section"><h4>Drive health details (SMART)</h4>{!!s.warnings?.length && <div className="gpu-note drive-warn"><AlertTriangle size={14} />{s.warnings.join(' · ')}</div>}
        <dl className="detail-list compact smart-grid">{smartRows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl></div>}
    </details>
  </Panel></div>;
}

export default function StoragePanel({d}: {d: Status | null}) {
  if (!d) return <Panel title="Drives" sub="Discovering storage"><div className="pad"><Skeleton h={90} /></div></Panel>;
  const disks = d.disks?.items || [];
  if (!d.disks?.available || !disks.length) return <Panel title="Drives"><Empty icon={HardDrive} title="No drives found">{d.disks?.error || 'No physical drives were reported by lsblk.'}</Empty></Panel>;
  const needsSetup = disks.some(x => x.smart?.state === 'needs-setup'), notInstalled = disks.some(x => x.smart?.state === 'not-installed'), cmd = d.disks.setupCommand || '';
  return <div className="storage-view">
    <div className="drive-cards">{disks.map(x => {
      const h = diskHealth(x), used = x.usage ? Math.round((x.usage.used / x.usage.total) * 100) : null, usedL = levelFor(used ?? 0, 80, 92);
      return <a key={x.name} href={`#disk-${x.name}`} className={`drive-card level-${h.level}`} onClick={e => { e.preventDefault(); document.getElementById(`disk-${x.name}`)?.scrollIntoView({behavior: 'smooth', block: 'start'}); }}>
        <div className="drive-card-top"><span className="resource-icon amber"><HardDrive size={16} /></span><div><strong>{x.model || x.name}</strong><small>{x.kind} · {dec(x.size)}{x.system ? ' · system' : ''}</small></div></div>
        <div className="drive-card-stats"><span title="Temperature"><Thermometer size={13} />{x.temperature != null ? `${Math.round(x.temperature)}°C` : '—'}</span><span title="Busy time over the last reading">{x.io.util}% busy</span><SmartBadge s={x.smart} /></div>
        <div className="meter"><span style={{width: `${used ?? 0}%`, background: usedL === 'ok' ? 'var(--amber)' : levelColor[usedL]}} /></div>
        <div className="meter-legend"><span>{x.usage ? `${bytes(x.usage.used)} of ${bytes(x.usage.total)} used` : 'Not mounted'}</span><span>{used != null ? `${used}%` : ''}</span></div>
      </a>;
    })}</div>
    <UsagePanel token={d.token} now={d.at} setupCommand={cmd} user={d.user} />
    {needsSetup && <div className="setup-notice"><ShieldCheck size={20} /><div><strong>Turn on drive health checks</strong>
      <p>Space, temperature, and speed are already live. To see drive wear and health warnings, open <strong>Host → Quick setup</strong> and enable Server controls with your password.</p>
      {cmd && <details className="details-box compact"><summary>Or run in terminal</summary><SetupCommand command={cmd} /></details>}</div></div>}
    {!needsSetup && notInstalled && <div className="setup-notice"><ShieldCheck size={20} /><div><strong>Install drive health tools</strong>
      <p>Install <code>smartmontools</code> on this computer to see drive wear and health warnings. Readings appear automatically once installed.</p></div></div>}
    {disks.map(x => <DrivePanel key={x.name} d={x} />)}
  </div>;
}
