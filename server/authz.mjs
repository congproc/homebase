const ROLE_RANK = new Map([['viewer', 0], ['operator', 1], ['owner', 2]]);
export const isRole = role => ROLE_RANK.has(role);

const VIEWER_GET = new Set([
  '/api/status', '/api/power', '/api/energy', '/api/profile', '/api/advisor', '/api/desktop', '/api/machine',
  '/api/update', '/api/alerts', '/api/traffic', '/api/ai/limits', '/api/storage', '/api/identity', '/api/summary', '/api/discovery', '/api/capabilities',
]);
const OPERATOR_GET = new Set(['/api/storage/trash', '/api/storage/cleanup', '/api/storage/item', '/api/storage/tree']);
const OWNER_GET = new Set(['/api/fleet/origins', '/api/setup', '/api/settings']);
const OPERATOR_POST = new Set(['/api/action', '/api/alerts', '/api/traffic/control', '/api/profile', '/api/power']);
const FLEET_ORIGINS_ACTIONS = new Map([['add', 'owner'], ['remove', 'owner']]);
const SETUP_ACTIONS = new Map([['power', 'owner'], ['tailscale', 'owner']]);
const SETTINGS_ACTIONS = new Map([['save', 'owner'], ['test-plug', 'owner']]);
const UPDATE_ACTIONS = new Map([['check', 'operator'], ['apply', 'owner']]);
const STORAGE_ACTIONS = new Map([
  ['scan', 'operator'], ['cancel', 'operator'], ['cleanup', 'owner'], ['delete-prepare', 'owner'],
  ['delete', 'owner'], ['delete-prepare-many', 'owner'], ['delete-many', 'owner'], ['trash-restore', 'owner'], ['trash-purge', 'owner'],
]);

export function requiredRole(method, legacyPath, payload) {
  if (method === 'GET') {
    if (VIEWER_GET.has(legacyPath)) return 'viewer';
    if (OPERATOR_GET.has(legacyPath)) return 'operator';
    if (OWNER_GET.has(legacyPath)) return 'owner';
  }
  if (method === 'POST') {
    if (OPERATOR_POST.has(legacyPath)) return 'operator';
    if (legacyPath === '/api/machine') return 'owner';
    if (legacyPath === '/api/update') return UPDATE_ACTIONS.get(payload?.action) ?? null;
    if (legacyPath === '/api/storage') return STORAGE_ACTIONS.get(payload?.action) ?? null;
    if (legacyPath === '/api/fleet/origins') return FLEET_ORIGINS_ACTIONS.get(payload?.action) ?? null;
    if (legacyPath === '/api/setup') return SETUP_ACTIONS.get(payload?.action) ?? null;
    // The settings handler reports malformed actions after the owner check.
    if (legacyPath === '/api/settings') return SETTINGS_ACTIONS.get(payload?.action) ?? 'owner';
  }
  return null;
}

export function authorize(actor, method, legacyPath, payload) {
  const required = requiredRole(method, legacyPath, payload);
  const rank = ROLE_RANK.get(actor?.role);
  if (required !== null && rank !== undefined && rank >= ROLE_RANK.get(required)) return {allowed: true, required};
  return {allowed: false, required, error: required === null ? 'Not allowed' : `This needs the ${required} role`};
}
