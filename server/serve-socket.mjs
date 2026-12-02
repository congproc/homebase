// Prepare and listen on the private Tailscale Serve socket.
import {chmodSync} from 'node:fs';
import {chmod, lstat, mkdir, unlink} from 'node:fs/promises';
import {dirname, isAbsolute} from 'node:path';

export async function prepareServeSocket(socketPath) {
  if (!isAbsolute(socketPath) || socketPath.includes('\0') || Buffer.byteLength(socketPath) > 100) throw Error('Invalid Tailscale socket path');
  const parent = dirname(socketPath).replace(/(?:\/\.|\/)+$/, '') || '/';
  await mkdir(parent, {mode: 0o700, recursive: true}).catch(e => { if (e.code !== 'EEXIST') throw e; });
  const dir = await lstat(parent);
  if (dir.isSymbolicLink()) throw Error('Tailscale socket parent is a symlink');
  if (!dir.isDirectory() || dir.uid !== process.getuid()) throw Error('Tailscale socket parent must be a directory owned by the service user');
  if ((dir.mode & 0o7777) !== 0o700) await chmod(parent, 0o700);
  const entry = await lstat(socketPath).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (entry) {
    if (!entry.isSocket()) throw Error('Tailscale socket path exists and is not a socket');
    await unlink(socketPath);
  }
  return socketPath;
}

export function listenServeSocket(server, socketPath) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      try { chmodSync(socketPath, 0o600); }
      catch (e) { server.close(); reject(e); return; }
      resolve();
    });
  });
}
