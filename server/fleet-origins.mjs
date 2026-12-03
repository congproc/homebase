import {mutateConfigFile} from './config-file.mjs';
import {parseAllowedOrigins} from './cors.mjs';
import {parseHttpsOrigin} from './pair.mjs';

const MAX_ORIGINS = 32;

export async function mutateAllowedOriginsFile(configPath, action, rawOrigin) {
  const origin = parseHttpsOrigin(rawOrigin);
  if (!origin) throw new Error('Expected an exact https:// origin (no path, query, or wildcard)');

  let changed = false;
  let origins;
  await mutateConfigFile(configPath, current => {
    origins = [...parseAllowedOrigins(current.access?.allowedOrigins)];
    if (action === 'add') {
      if (origins.includes(origin)) return;
      if (origins.length >= MAX_ORIGINS) throw new Error(`At most ${MAX_ORIGINS} allowed origins are supported`);
      origins.push(origin);
    } else if (action === 'remove') {
      const index = origins.indexOf(origin);
      if (index === -1) return;
      origins.splice(index, 1);
    } else {
      throw new Error('Unsupported action');
    }

    const access = current.access && typeof current.access === 'object' && !Array.isArray(current.access) ? current.access : {};
    changed = true;
    return {...current, access: {...access, allowedOrigins: origins}};
  });

  return {origin, origins: Object.freeze(origins), changed};
}

export function createFleetOrigins({configPath, initialOrigins = []}) {
  let origins = Object.freeze([...initialOrigins]);

  async function runMutation(action, rawOrigin) {
    const result = await mutateAllowedOriginsFile(configPath, action, rawOrigin);
    origins = result.origins;
    return result;
  }

  return {
    list: () => origins,
    add: origin => runMutation('add', origin),
    remove: origin => runMutation('remove', origin),
  };
}
