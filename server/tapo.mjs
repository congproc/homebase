// Local LAN KLAP v2 client for TP-Link Tapo energy-monitoring plugs.
import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import http from 'node:http';

const sha256 = (...p) => createHash('sha256').update(Buffer.concat(p)).digest();
const sha1 = s => createHash('sha1').update(s, 'utf8').digest();
const seqBytes = s => { const b = Buffer.alloc(4); b.writeInt32BE(s); return b; };

export const authHash = (email, password) => sha256(sha1(email), sha1(password));
export function deriveSession(localSeed, remoteSeed, auth) {
  const base = Buffer.concat([localSeed, remoteSeed, auth]), iv = sha256(Buffer.from('iv'), base);
  return {key: sha256(Buffer.from('lsk'), base).subarray(0, 16), ivPrefix: iv.subarray(0, 12), seq: iv.readInt32BE(28), sig: sha256(Buffer.from('ldk'), base).subarray(0, 28)};
}
export function encrypt(session, seq, text) {
  const c = createCipheriv('aes-128-cbc', session.key, Buffer.concat([session.ivPrefix, seqBytes(seq)]));
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([sha256(session.sig, seqBytes(seq), body), body]);
}
export function decrypt(session, seq, data) {
  if (data.length < 48) throw Error('Short reply from the plug');
  const d = createDecipheriv('aes-128-cbc', session.key, Buffer.concat([session.ivPrefix, seqBytes(seq)]));
  return Buffer.concat([d.update(data.subarray(32)), d.final()]).toString('utf8');
}

const SESSION_ERRORS = new Set([-1012, 9999, -1301]);
const ERRORS = {'-1501': 'The plug rejected the email or password', '-1008': 'The plug did not accept the request', '-1002': 'The plug did not understand the request'};

export class TapoClient {
  constructor({host, email, password, timeout = 4000}) {
    if (!host || !email || !password) throw Error('Tapo host, email and password are required');
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(host)) throw Error('Invalid Tapo host');
    Object.assign(this, {host, auth: authHash(email, password), timeout, session: null, queue: Promise.resolve()});
  }
  post(path, body, cookie) {
    return new Promise((resolve, reject) => {
      const req = http.request({host: this.host, port: 80, path, method: 'POST', timeout: this.timeout, agent: false,
        headers: {'Content-Length': body.length, ...(cookie ? {Cookie: cookie} : {})}}, res => {
        const chunks = [];
        let size = 0;
        res.on('data', c => { size += c.length; if (size > 65536) req.destroy(Error('The plug sent an unexpected reply')); else chunks.push(c); });
        res.on('end', () => resolve({status: res.statusCode, data: Buffer.concat(chunks), cookie: [res.headers['set-cookie'] || []].flat().join('; ')}));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(Error('The plug did not answer in time')));
      const deadline = setTimeout(() => req.destroy(Error('The plug did not answer in time')), this.timeout * 2).unref();
      req.on('close', () => clearTimeout(deadline));
      req.on('error', e => reject(e.code === 'EHOSTUNREACH' || e.code === 'ECONNREFUSED' ? Error(`Cannot reach the plug at ${this.host}`) : e));
      req.end(body);
    });
  }
  async handshake() {
    this.session = null;
    const localSeed = randomBytes(16), h1 = await this.post('/app/handshake1', localSeed);
    if (h1.status !== 200 || h1.data.length !== 48) throw Error(`The plug refused the connection (HTTP ${h1.status}). Is Third-Party Compatibility on in the Tapo app?`);
    const cookie = /TP_SESSIONID=[^;]+/.exec(h1.cookie || '')?.[0], timeout = Number(/TIMEOUT=(\d+)/.exec(h1.cookie || '')?.[1]) || 86400;
    const remoteSeed = h1.data.subarray(0, 16), serverHash = h1.data.subarray(16);
    if (!sha256(localSeed, remoteSeed, this.auth).equals(serverHash)) throw Error('Wrong Tapo email or password (use the Tapo account the plug is registered to)');
    const h2 = await this.post('/app/handshake2', sha256(remoteSeed, localSeed, this.auth), cookie);
    if (h2.status !== 200) throw Error(`The plug rejected the login (HTTP ${h2.status})`);
    this.session = {...deriveSession(localSeed, remoteSeed, this.auth), cookie, expires: Date.now() + Math.max(60, timeout - 300) * 1000};
  }
  request(method, params) {
    const run = this.queue.then(() => this.send(method, params, true));
    this.queue = run.catch(() => {});
    return run;
  }
  async send(method, params, retry) {
    if (!this.session || Date.now() > this.session.expires) await this.handshake();
    const s = this.session, seq = (s.seq = (s.seq + 1) | 0);
    const r = await this.post(`/app/request?seq=${seq}`, encrypt(s, seq, JSON.stringify(params === undefined ? {method} : {method, params})), s.cookie);
    if (r.status !== 200) { this.session = null; if (retry) return this.send(method, params, false); throw Error(`The plug answered HTTP ${r.status}`); }
    const reply = JSON.parse(decrypt(s, seq, r.data));
    if (reply.error_code !== 0) {
      if (SESSION_ERRORS.has(reply.error_code) && retry) { this.session = null; return this.send(method, params, false); }
      throw Error(ERRORS[reply.error_code] || `The plug returned error ${reply.error_code} for ${method}`);
    }
    return reply.result ?? {};
  }
}
