export const PROTOCOL = Object.freeze({version: 1, min: 1});
export const V1_GET = Object.freeze([
  'identity', 'summary', 'discovery', 'fleet/origins', 'setup', 'settings', 'capabilities', 'status', 'power', 'energy', 'profile', 'advisor', 'desktop', 'machine',
  'update', 'alerts', 'traffic', 'ai/limits', 'storage', 'storage/trash', 'storage/cleanup', 'storage/item', 'storage/tree',
]);
export const V1_POST = Object.freeze(['action', 'power', 'profile', 'traffic/control', 'alerts', 'update', 'machine', 'storage', 'fleet/origins', 'setup', 'settings']);

export function envelope({hostId, agentVersion, now}, data) {
  return {protocol: PROTOCOL.version, hostId, agentVersion, generatedAt: now(), data};
}

export function errorEnvelope({hostId}, code, message) {
  return {protocol: PROTOCOL.version, hostId, error: {code, message}};
}

const PREFIX = '/api/v1/';
export function toLegacy(pathname) {
  return pathname.startsWith(PREFIX) && pathname.length > PREFIX.length ? `/api/${pathname.slice(PREFIX.length)}` : null;
}

export function apiCapabilities(features) {
  return [
    'status', 'metrics', 'storage', 'services',
    ...(features.ai?.on ? ['ai'] : []),
    'power',
    ...(features.energy?.on ? ['energy'] : []),
    'events', 'actions',
    ...(features.traffic?.on ? ['traffic'] : []),
    'alerts', 'update',
  ];
}

export function createV1Router({identity, agentVersion, platform, features, capabilities, legacyGet, statusObject, summary, discovery, fleetOrigins, setup, settings, legacyPost, checkToken, authorize, now = Date.now}) {
  const hostId = identity?.hostId ?? null;
  const context = {hostId, agentVersion, now};
  const ok = data => ({status: 200, body: envelope(context, data)});
  const fail = (status, code, message) => ({status, body: errorEnvelope(context, code, message)});
  const resolvePlatform = () => (typeof platform === 'function' ? platform() : platform);
  const resolveCapabilities = resolvedFeatures => (typeof capabilities === 'function' ? capabilities(resolvedFeatures) : apiCapabilities(resolvedFeatures));

  return {
    async handle({method, pathname, url, headers, readBody, actor}) {
      const legacyPath = toLegacy(pathname);
      const suffix = legacyPath?.slice('/api/'.length);
      const get = method === 'GET' && V1_GET.includes(suffix);
      const post = method === 'POST' && V1_POST.includes(suffix);
      if (!get && !post) return fail(404, 'not_found', 'Not found');
      if (!identity) return fail(500, 'internal', 'Host identity unavailable');

      try {
        let payload;
        if (post) {
          if (!checkToken(headers)) return fail(403, 'forbidden', 'Refresh the dashboard and try again');
          if (headers['x-homebase-host'] !== hostId) return fail(409, 'wrong_host', 'X-Homebase-Host does not match this host');
          const body = await readBody();
          if (!body.ok) return fail(body.status, body.code, body.message);
          payload = body.payload;
        }

        const access = authorize(actor, method, legacyPath, payload);
        if (!access.allowed) return fail(403, 'forbidden', access.error);

        if (suffix === 'identity') {
          const resolved = features();
          return {status: 200, body: {
            hostId, displayName: identity.displayName, agentVersion, protocol: PROTOCOL, platform: resolvePlatform(),
            capabilities: resolveCapabilities(resolved), warnings: identity.warnings, time: now(),
          }};
        }
        if (suffix === 'summary') return ok(await summary());
        if (suffix === 'discovery') return ok(await discovery({refresh: url?.searchParams?.get('refresh') === '1'}));
        if (suffix === 'fleet/origins') {
          try {
            return ok(post ? await fleetOrigins.post(payload) : await fleetOrigins.get());
          } catch (error) {
            return fail(400, 'bad_request', String(error?.message ?? error));
          }
        }
        if (suffix === 'setup') {
          try {
            return ok(post ? await setup.run(payload) : await setup.status());
          } catch (error) {
            return fail(400, 'bad_request', String(error?.message ?? error));
          }
        }
        if (suffix === 'settings') {
          if (!settings) return fail(404, 'not_found', 'Settings are not available on this host');
          try {
            return ok(post ? await settings.post(payload, actor) : await settings.get());
          } catch (error) {
            const message = String(error?.message ?? error);
            if (error?.status === 429) return fail(429, 'rate_limited', message);
            return fail(400, 'bad_request', message);
          }
        }
        if (suffix === 'capabilities') {
          const resolved = features();
          return ok({features: resolved, api: resolveCapabilities(resolved)});
        }

        let data;
        try {
          if (post) data = await legacyPost(legacyPath, payload);
          else if (suffix === 'status') data = await statusObject();
          else data = await legacyGet(legacyPath, url);
        } catch (error) {
          return fail(400, 'bad_request', String(error?.message ?? error));
        }
        return ok(data);
      } catch {
        return fail(500, 'internal', 'Unable to complete request');
      }
    },
  };
}
