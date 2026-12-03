import {randomUUID} from 'node:crypto';
import {mkdir, open, readFile, rename, rm} from 'node:fs/promises';
import {dirname} from 'node:path';

export async function readConfigObject(path) {
  let contents;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }

  let data;
  try {
    data = JSON.parse(contents);
  } catch {
    throw new Error('Config file must contain valid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Config file must contain a JSON object');
  }
  return data;
}

export async function writeConfigObject(path, data) {
  const contents = JSON.stringify(data, null, 2) + '\n';
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  const tmp = `${path}.tmp-${randomUUID()}`;
  const file = await open(tmp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, {force: true}).catch(() => {});
    throw error;
  }
}

let writing = Promise.resolve();

export function serializeConfigOperation(fn) {
  const job = writing.then(fn);
  writing = job.catch(() => {});
  return job;
}

export function mutateConfigFile(path, fn) {
  return serializeConfigOperation(async () => {
    const current = await readConfigObject(path);
    const next = await fn(current);
    if (next === undefined) return current;
    await writeConfigObject(path, next);
    return next;
  });
}
