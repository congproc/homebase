import os from 'node:os';
import {mutateConfigFile, readConfigObject} from './config-file.mjs';
import {FEATURE_IDS, parseOverrides} from './features.mjs';
import {TapoClient as DefaultTapoClient} from './tapo.mjs';
import {parseTariff} from './tariff.mjs';

const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const CURRENCY = /^[A-Za-z₫$€£¥ ]{0,8}$/;
const PRESETS = new Set(['evn', 'flat', 'custom', 'none']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const configNumber = value => typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;

function validatePlug({host, email}) {
  if (typeof host !== 'string' || !HOST.test(host)) throw new Error('Enter a valid plug hostname or IP address');
  if (typeof email !== 'string' || email.length < 3 || email.length > 254 || !email.includes('@')) {
    throw new Error('Enter a valid Tapo email address');
  }
}

function resolvePassword(requested, stored) {
  if (requested === undefined && typeof stored === 'string' && stored.length > 0) return stored;
  if (typeof requested === 'string' && requested.length >= 1 && requested.length <= 256) return requested;
  throw new Error('Enter a Tapo password between 1 and 256 characters');
}

function readTariff(energy) {
  const pricePerKwh = configNumber(energy.pricePerKwh);
  const currency = typeof energy.currency === 'string' ? energy.currency : '';
  let tariff;
  try {
    tariff = parseTariff(energy.tariff, {pricePerKwh: Number.isFinite(pricePerKwh) ? pricePerKwh : 0, currency});
  } catch {
    // Manually edited tariff data may contain malformed tiers.
  }
  const vat = energy.vat === '' ? NaN : configNumber(energy.vat);
  return {
    preset: tariff?.id ?? 'none',
    pricePerKwh: tariff?.id === 'flat' ? pricePerKwh : null,
    currency: tariff?.currency ?? '',
    vat: Number.isFinite(vat) && vat >= 0 && vat <= 1 ? vat : null,
  };
}

function saveEnergy(file, {plug, tariff, householdKwh}) {
  const energy = object(file.energy) ? {...file.energy} : {};
  if (plug === null) delete energy.tapo;
  else {
    if (!object(plug)) throw new Error('Enter the Tapo plug details or remove the plug');
    validatePlug(plug);
    const previous = object(energy.tapo) ? energy.tapo : {};
    // A stored password is only reused for the same plug and account.
    const sameAccount = previous.host === plug.host && previous.email === plug.email;
    const password = resolvePassword(plug.password === '' ? undefined : plug.password, sameAccount ? previous.password : undefined);
    energy.tapo = {...previous, host: plug.host, email: plug.email, password};
  }

  if (!object(tariff) || !PRESETS.has(tariff.preset)) throw new Error('Choose a valid electricity tariff');
  const {preset, pricePerKwh, currency, vat = null} = tariff;
  if ((preset === 'flat' || currency !== undefined) && (typeof currency !== 'string' || !CURRENCY.test(currency))) {
    throw new Error('Enter a currency of up to 8 letters, spaces or currency symbols');
  }
  if (vat !== null && (!Number.isFinite(vat) || vat < 0 || vat > 1)) throw new Error('Enter VAT as a number between 0 and 1');
  if (!Number.isFinite(householdKwh) || householdKwh < 0 || householdKwh > 100000) {
    throw new Error('Enter monthly household usage between 0 and 100,000 kWh');
  }

  if (preset === 'evn') energy.tariff = 'evn';
  if (preset === 'flat') {
    if (!Number.isFinite(pricePerKwh) || pricePerKwh <= 0 || pricePerKwh >= 1e7) {
      throw new Error('Enter a price per kWh greater than 0 and below 10,000,000');
    }
    delete energy.tariff;
    energy.pricePerKwh = pricePerKwh;
    energy.currency = currency;
  }
  if (preset === 'none') {
    delete energy.tariff;
    delete energy.pricePerKwh;
  }
  if (vat === null) delete energy.vat;
  else energy.vat = vat;
  energy.householdKwh = householdKwh;
  return {...file, energy};
}

function saveSection(file, payload) {
  switch (payload.section) {
    case 'general': {
      const {displayName} = payload;
      if (typeof displayName !== 'string' || displayName.length > 64 || /\p{Cc}/u.test(displayName)) {
        throw new Error('Enter a display name of up to 64 characters without control characters');
      }
      const next = {...file};
      if (displayName.trim()) next.displayName = displayName.trim();
      else delete next.displayName;
      return next;
    }
    case 'energy':
      return saveEnergy(file, payload);
    case 'features': {
      if (!object(payload.overrides)) throw new Error('Choose valid feature overrides');
      const features = object(file.features) ? {...file.features} : {};
      for (const [id, value] of Object.entries(payload.overrides)) {
        if (!FEATURE_IDS.includes(id) || (value !== null && typeof value !== 'boolean')) {
          throw new Error('Choose Automatic, On or Off for a supported feature');
        }
        if (value === null) delete features[id];
        else features[id] = value;
      }
      return {...file, features};
    }
    case 'discovery': {
      if (typeof payload.enabled !== 'boolean') throw new Error('Choose whether discovery is enabled');
      const discovery = object(file.discovery) ? file.discovery : {};
      return {...file, discovery: {...discovery, enabled: payload.enabled}};
    }
    default:
      throw new Error('Choose a valid settings section');
  }
}

function friendlyPlugError(error, host, password) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/third.party compatibility/i.test(message)) return 'Turn on Third-Party Compatibility in the Tapo app';
  if (/auth|email or password|rejected the login/i.test(message)) return 'The Tapo email or password was not accepted';
  return host.includes(password) ? "Couldn't reach the plug" : `Couldn't reach a plug at ${host}`;
}

export function createSettings({configPath, hostname = os.hostname(), env = process.env,
  exit = code => process.exit(code), audit, TapoClient = DefaultTapoClient, now = Date.now}) {
  let testing = false;
  let testTimes = [];
  let restartTimer;

  function view(file) {
    const displayName = typeof file.displayName === 'string' ? file.displayName.trim() : '';
    const energy = file.energy ?? {};
    const tapo = energy.tapo;
    const plug = typeof tapo?.host === 'string' && HOST.test(tapo.host) && typeof tapo.email === 'string' && tapo.email
      ? {host: tapo.host, email: tapo.email, hasPassword: typeof tapo.password === 'string' && tapo.password.length > 0} : null;
    const householdKwh = configNumber(energy.householdKwh);
    const overrides = parseOverrides(file.features);
    return {
      general: {displayName: displayName && displayName.length <= 64 ? displayName : null, hostname},
      energy: {plug, tariff: readTariff(energy), householdKwh: Number.isFinite(householdKwh) && householdKwh > 0 ? householdKwh : 0},
      features: Object.fromEntries(FEATURE_IDS.map(id => [id, overrides[id] ?? null])),
      discovery: {enabled: file.discovery?.enabled !== false},
      restart: {supported: Boolean(env.INVOCATION_ID)},
    };
  }

  async function testPlug({host, email, password}) {
    if (testing) throw Object.assign(new Error('A plug test is already running'), {status: 429});
    const at = now();
    testTimes = testTimes.filter(time => at - time < 60_000);
    if (testTimes.length >= 10) throw Object.assign(new Error('Too many plug tests. Try again in a minute'), {status: 429});
    validatePlug({host, email});

    testing = true;
    testTimes.push(at);
    try {
      if (password === undefined) {
        const {energy} = await readConfigObject(configPath);
        const stored = energy?.tapo;
        password = resolvePassword(undefined, stored?.host === host && stored.email === email ? stored.password : undefined);
      } else {
        password = resolvePassword(password);
      }

      let info;
      try {
        const client = new TapoClient({host, email, password, timeout: 4000});
        await client.handshake();
        info = await client.request('get_device_info');
      } catch (error) {
        throw new Error(friendlyPlugError(error, host, password));
      }
      if (typeof info?.model !== 'string' || !info.model || info.model.includes(password)) {
        throw new Error('The plug did not return a valid device model');
      }
      const name = typeof info.nickname === 'string' ? Buffer.from(info.nickname, 'base64').toString('utf8') : '';
      return {ok: true, model: info.model, name: name && !name.includes(password) ? name : null};
    } finally {
      testing = false;
    }
  }

  return {
    get: async () => view(await readConfigObject(configPath)),
    async post(payload, actor) {
      if (payload?.action === 'test-plug') return testPlug(payload);
      if (payload?.action !== 'save') throw new Error('Choose a valid settings action');

      let changed = false;
      const file = await mutateConfigFile(configPath, current => {
        const next = saveSection(current, payload);
        if (JSON.stringify(next) === JSON.stringify(current)) return undefined;
        changed = true;
        return next;
      });
      const settings = view(file);
      if (!changed) return {saved: true, restarting: false, unchanged: true, settings};
      audit?.record({actor: actor?.login ?? 'local', role: actor?.role ?? 'owner', transport: actor?.transport,
        method: 'POST', path: '/api/v1/settings', payload: {action: 'settings.save', id: payload.section}, outcome: 'ok'});
      const restarting = settings.restart.supported;
      if (restarting) {
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => exit(0), 500).unref();
      }
      return {saved: true, restarting, settings};
    },
  };
}
