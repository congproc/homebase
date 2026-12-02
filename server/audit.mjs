import {appendFile, chmod, mkdir, rename, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';

const short = value => typeof value === 'string' ? value.slice(0, 120) : null;

function safeError(error, payload) {
  if (typeof error !== 'string') return null;
  const paths = Array.isArray(payload?.paths) ? payload.paths : [payload?.paths];
  const privateValues = [payload?.password, payload?.path, ...paths];
  // Handler errors can include file paths from state or echo private request fields.
  if (error.includes('/') || privateValues.some(value => typeof value === 'string' && value && error.includes(value))) {
    return 'Request failed';
  }
  return short(error);
}

export function createAudit({file = join(homedir(), '.local/state/homebase/audit.jsonl'), maxBytes = 1_048_576, hostId = null, now = Date.now} = {}) {
  const dir = dirname(file);
  let pending = Promise.resolve();
  let warned = false;

  return {
    record({actor, role, transport, method, path, payload, outcome, error}) {
      pending = pending.then(async () => {
        // Keep the first string in id, mount, tool, kind order, and store mode separately.
        const action = short(payload?.action);
        const target = short(payload?.id) ?? short(payload?.mount) ?? short(payload?.tool) ?? short(payload?.kind);
        const mode = short(payload?.mode);
        const message = safeError(error, payload);
        const line = JSON.stringify({
          at: now(), hostId, actor, role, transport, method, path, action, target,
          ...(mode !== null ? {mode} : {}), outcome, ...(message !== null ? {error: message} : {}),
        }) + '\n';

        await mkdir(dir, {recursive: true, mode: 0o700});
        const existing = await stat(file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (existing && (existing.mode & 0o777) !== 0o600) await chmod(file, 0o600);
        if (existing?.size > 0 && existing.size + Buffer.byteLength(line) > maxBytes) await rename(file, `${file}.1`);
        await appendFile(file, line, {mode: 0o600});
      }).catch(() => {
        if (!warned) {
          warned = true;
          console.warn('Homebase: unable to write the audit log');
        }
      });
      return pending;
    },
  };
}
