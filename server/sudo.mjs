// Shared cached `sudo -n -l` rule lookup with in-flight deduplication.
import {execFile} from 'node:child_process';

let cache = {at: 0, output: ''};
let inflight = null;

/** Reads `sudo -n -l` output, caching results for `ttl` ms and deduplicating concurrent calls. */
export async function sudoRules({ttl = 60000} = {}) {
  const now = Date.now();
  if (cache.at && now - cache.at < ttl) return cache.output;
  if (inflight) return inflight;
  inflight = new Promise(resolve => {
    execFile('sudo', ['-n', '-l'], {timeout: 6000, maxBuffer: 1024 * 1024}, (e, out) => {
      const output = e ? '' : out || '';
      cache = {at: Date.now(), output};
      inflight = null;
      resolve(output);
    });
  });
  return inflight;
}

/** Checks a command fragment, refreshing a cached miss after at most one minute. */
export async function sudoAllows(fragment, ttl = 60000) {
  const allowed = cache.output.includes(fragment);
  return (await sudoRules({ttl: allowed ? ttl : Math.min(ttl, 60000)})).includes(fragment);
}

/** Clears the cached `sudo -n -l` rules. */
export function forgetSudoCache() {
  cache = {at: 0, output: ''};
}
