/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md.
 *
 * What the head is told about letting apps in (`features.outside`): `TENANT_OUTSIDE`, one JSON object the host renders only while the
 * feature is on (`src/render/render-env.mjs`). Without it there is no sign-in for apps, no `/mcp` and no metadata: every one of those
 * paths answers 404. A value that cannot be read counts as off.
 *
 * The object: `{ maxDays, functions: { memory?, skills?, projects?, personalConnectors? }, connectors: [{ name, title, max }],
 * voices: [{ id, name, max }], never: [name], keysWithoutEnd }`. A level left out means the administrator has opened nothing to apps (it is "as today" for paired machines
 * only, which apps are not).
 */

/** The longest an app may be let in for, in days (`MAX_OUTSIDE_DAYS` in `src/tenant/outside.mjs`). */
const MAX_DAYS = 90;
/** The one resource a token is for, and the scope that names it. */
const SCOPE = 'mcp';

let parsed = { raw: undefined, server: undefined, config: null };

/** The installation's settings for apps, or null while the feature is off. Read once per value of the two variables. */
function outsideConfig(env = process.env) {
  const raw = env.TENANT_OUTSIDE;
  const server = env.DOMAIN_SERVER;
  if (parsed.raw === raw && parsed.server === server) {
    return parsed.config;
  }
  let config = null;
  try {
    const value = JSON.parse(raw ?? '');
    const { origin } = new URL(server);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const days = Number.isInteger(value.maxDays) ? value.maxDays : MAX_DAYS;
      config = Object.freeze({
        origin,
        issuer: `${origin}/oauth`,
        resource: `${origin}/mcp`,
        resourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
        maxDays: Math.min(Math.max(days, 1), MAX_DAYS),
        functions: value.functions ?? {},
        connectors: Array.isArray(value.connectors) ? value.connectors : [],
        voices: Array.isArray(value.voices) ? value.voices : [],
        never: new Set(Array.isArray(value.never) ? value.never : []),
        keysWithoutEnd: value.keysWithoutEnd === true,
      });
    }
  } catch {
    config = null;
  }
  parsed = { raw, server, config };
  return config;
}

module.exports = { outsideConfig, SCOPE };
