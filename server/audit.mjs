import {appendFile, chmod, mkdir, rename, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';

const DENIAL_WINDOW_MS = 60_000;
const DENIAL_TOKEN_MS = DENIAL_WINDOW_MS / 20;
const MAX_PENDING = 1_000;

const short = (value, limit = 120) => typeof value === 'string' ? value.slice(0, limit) : null;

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
  let queued = 0;
  let warned = false;
  // Track token credit in milliseconds so repeated partial refills remain exact.
  let denialCredit = DENIAL_WINDOW_MS;
  let lastRefill;
  let suppressed = 0;

  function enqueue(record) {
    queued++;
    pending = pending.then(async () => {
      const line = JSON.stringify(record) + '\n';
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
    }).finally(() => {
      queued--;
    });
  }

  return {
    record({actor, role, attemptedLogin, transport, method, path, payload, outcome, error}) {
      const at = now();
      if (actor === 'unknown' && role == null && outcome === 'denied') {
        lastRefill ??= at;
        if (at > lastRefill) {
          denialCredit = Math.min(DENIAL_WINDOW_MS, denialCredit + (at - lastRefill));
          lastRefill = at;
        }
        const needed = suppressed ? 2 : 1;
        if (denialCredit < DENIAL_TOKEN_MS || queued + needed > MAX_PENDING) {
          suppressed++;
          return pending;
        }
        denialCredit -= DENIAL_TOKEN_MS;
      }

      if (suppressed) {
        enqueue({at, hostId, actor: 'unknown', role: null, transport: null, method: null, path: null,
          action: null, target: null, outcome: 'denied', suppressed});
        suppressed = 0;
      }

      // Keep the first string in id, mount, tool, kind, origin order, and store mode separately.
      const action = short(payload?.action);
      const target = short(payload?.id) ?? short(payload?.mount) ?? short(payload?.tool) ?? short(payload?.kind) ?? short(payload?.origin);
      const mode = short(payload?.mode);
      const message = safeError(error, payload);
      const login = short(attemptedLogin, 254);
      enqueue({at, hostId, actor, role, transport, method, path: short(path, 256), action, target,
        ...(login ? {attemptedLogin: login} : {}), ...(mode !== null ? {mode} : {}),
        outcome, ...(message !== null ? {error: message} : {}),
      });
      return pending;
    },
  };
}
