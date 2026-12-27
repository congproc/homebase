// Password verification (PAM unix_chkpwd) and password-confirmed reboot/poweroff with lockout.
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import os from 'node:os';
import {config} from './config.mjs';
import {sudoAllows} from './sudo.mjs';

export const MACHINE_ACTIONS = ['reboot', 'poweroff', 'sleep'];
const exec = (bin, args, {input, timeout = 30000} = {}) => new Promise(resolve => {
  const c = execFile(bin, args, {timeout, maxBuffer: 1024 * 1024}, (e, out, err) =>
    resolve({ok: !e, output: out.trim(), error: e ? (e.code === 'ENOENT' ? 'Not installed' : err.trim() || e.message) : undefined}));
  c.stdin?.on('error', () => {}); c.stdin?.end(input ?? '');
});

export function createLimiter({max = 5, window = 600000, lockout = 900000} = {}) {
  let failures = [], lockedUntil = 0;
  return {
    retryAfter: (now = Date.now()) => lockedUntil > now ? Math.ceil((lockedUntil - now) / 1000) : 0,
    fail(now = Date.now()) {
      failures = [...failures.filter(t => now - t < window), now];
      if (failures.length >= max) { lockedUntil = now + lockout; failures = []; return 0; }
      return max - failures.length;
    },
    reset() { failures = []; lockedUntil = 0; },
  };
}

const limiter = createLimiter();
export const passwordRetryAfter = () => limiter.retryAfter();
let gate = Promise.resolve();
const exclusive = fn => { const run = gate.then(fn); gate = run.catch(() => {}); return run; };
const badPwd = p => typeof p !== 'string' || !p || p.length > 512 || p.includes('\0');
const failMsg = left => left > 0 ? `Incorrect password (${left} attempt${left === 1 ? '' : 's'} left)` : 'Incorrect password. Locked for 15 min.';

export function verifyOwnPassword(password, {chkpwd = ['/usr/sbin/unix_chkpwd', '/sbin/unix_chkpwd'].find(p => existsSync(p)), user = os.userInfo().username, delay = 2000} = {}) {
  if (badPwd(password)) return Promise.reject(Error('Enter the server account password'));
  return exclusive(async () => {
    const wait = limiter.retryAfter();
    if (wait) throw Error(`Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} min.`);
    if (!chkpwd) throw Error('Password check is unavailable (unix_chkpwd not found)');
    if (!(await exec(chkpwd, [user, 'nonull'], {input: password + '\0', timeout: 20000})).ok) {
      await new Promise(r => setTimeout(r, delay));
      throw Error(failMsg(limiter.fail()));
    }
    limiter.reset();
  });
}

export const getMachine = async () => {
  const [control, sleepControl] = await Promise.all([
    sudoAllows(`${config.powerHelper} machine`),
    sudoAllows(`${config.powerHelper} machine sleep`),
  ]);
  return {control, sleepControl, setupCommand: config.setupCommand, retryAfter: limiter.retryAfter()};
};

export async function machineAction(action, password) {
  if (!MACHINE_ACTIONS.includes(action)) throw Error('Unsupported action');
  if (badPwd(password)) throw Error('Enter the server account password');
  return exclusive(async () => {
    const wait = limiter.retryAfter();
    if (wait) throw Error(`Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} min.`);
    const machine = await getMachine();
    if (action === 'sleep' ? !machine.sleepControl : !machine.control) {
      throw Error(action === 'sleep'
        ? 'Sleep now needs the updated admin setup. Run: ' + config.setupCommand
        : 'Reboot and power off need the updated admin setup. Run: ' + config.setupCommand);
    }
    const result = await exec('sudo', ['-n', config.powerHelper, 'machine', action], {input: password, timeout: 30000});
    if (!result.ok) {
      if (/incorrect password/i.test(result.error || '')) throw Error(failMsg(limiter.fail()));
      throw Error(result.error || `Could not ${action}`);
    }
    limiter.reset();
    if (action === 'sleep') {
      let wakeInfo = {};
      try { wakeInfo = JSON.parse(result.output || '{}'); } catch {}
      const wakeTime = typeof wakeInfo.wakeTime === 'string' ? wakeInfo.wakeTime : null;
      const wakeAt = typeof wakeInfo.wakeAt === 'string' ? wakeInfo.wakeAt : null;
      return {
        output: wakeTime
          ? `Going to sleep in a few seconds. Scheduled to wake at ${wakeTime}.`
          : 'Going to sleep in a few seconds. It will wake at the scheduled wake time.',
        ...(wakeTime ? {wakeTime} : {}),
        ...(wakeAt ? {wakeAt} : {}),
      };
    }
    return {output: action === 'reboot' ? 'Restarting in a few seconds. The dashboard comes back when the server is up.' : 'Powering off in a few seconds.'};
  });
}
