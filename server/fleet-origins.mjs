import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {parseAllowedOrigins} from './cors.mjs';
import {parseHttpsOrigin} from './pair.mjs';

const MAX_ORIGINS = 32;

async function readConfigObject(configPath) {
  try {
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Config file must contain a JSON object');
    }
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function writeConfigObject(configPath, data) {
  await mkdir(path.dirname(configPath), {recursive: true, mode: 0o700});
  const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  await rename(tmp, configPath);
}

export async function mutateAllowedOriginsFile(configPath, action, rawOrigin) {
  const origin = parseHttpsOrigin(rawOrigin);
  if (!origin) throw new Error('Expected an exact https:// origin (no path, query, or wildcard)');

  const file = await readConfigObject(configPath);
  const current = [...parseAllowedOrigins(file.access?.allowedOrigins)];

  let next;
  let changed = false;
  if (action === 'add') {
    if (current.includes(origin)) {
      next = current;
    } else {
      if (current.length >= MAX_ORIGINS) throw new Error(`At most ${MAX_ORIGINS} allowed origins are supported`);
      next = [...current, origin];
      changed = true;
    }
  } else if (action === 'remove') {
    next = current.filter(entry => entry !== origin);
    changed = next.length !== current.length;
  } else {
    throw new Error('Unsupported action');
  }

  if (changed) {
    const access = file.access && typeof file.access === 'object' && !Array.isArray(file.access) ? {...file.access} : {};
    access.allowedOrigins = next;
    await writeConfigObject(configPath, {...file, access});
  }

  return {origin, origins: Object.freeze(next), changed};
}

export function createFleetOrigins({configPath, initialOrigins = []}) {
  let origins = Object.freeze([...initialOrigins]);
  let writing = Promise.resolve();

  function runMutation(action, rawOrigin) {
    const job = writing.then(async () => {
      const result = await mutateAllowedOriginsFile(configPath, action, rawOrigin);
      origins = result.origins;
      return result;
    });
    writing = job.catch(() => {});
    return job;
  }

  return {
    list: () => origins,
    add: origin => runMutation('add', origin),
    remove: origin => runMutation('remove', origin),
  };
}
