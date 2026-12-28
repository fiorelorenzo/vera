import type { TranslationKeys } from '~/hooks';
import { ownToolOf } from '~/components/Logo/ownTools';
import type { LogoRef } from '~/components/Logo';
import type { Localized, Path, SchemaNode } from './types';

/**
 * The names the guided forms show for things the configuration identifies by a code: a voice by its name, a connector by its
 * title, a capability in a sentence. Pure, so the pickers and the review draw the same words.
 */

/** A text the configuration gives either as one string or one per language, in the person's language. */
export function textOf(value: unknown, lang: string): string {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    const text = value as Localized;
    const own = lang.startsWith('it') ? text.it : text.en;
    return own ?? text.en ?? text.it ?? '';
  }
  return '';
}

export type Voice = Record<string, any>;
export type Server = Record<string, any>;

export const voiceLabel = (voice: Voice, lang: string): string =>
  textOf(voice.label, lang) || String(voice.id);

export { readableName } from '@librechat/chat';
import { readableName } from '@librechat/chat';

/** A connector by its title in the person's language, else a readable form of its name; never the machine name as it is. */
export const serverTitle = (server: Server, lang: string): string =>
  textOf(server.title, lang) || readableName(String(server.name));

/** A connector's title looked up by its machine name, for a list that holds only names (a voice's connectors, a tools list). */
export const serverTitleOf = (servers: Server[], name: string, lang: string): string => {
  const server = servers.find((s) => s.name === name);
  return server ? serverTitle(server, lang) : readableName(name);
};

/** A palette hue by its name in words (the palette's keys are codes: `seaview`, `harbor-blue`). */
export const hueName = (hue: string): string => readableName(hue);

export type UsedBy =
  | { kind: 'server'; name: string }
  | { kind: 'signin' }
  | { kind: 'notifications' }
  | { kind: 'other'; text: string };

/** What the service says a credential is used by (`server linear-x`, `sign-in`, `notifications`, or a path) as a shape the page can word. */
export function parseUsedBy(entry: string): UsedBy {
  if (entry.startsWith('server ')) return { kind: 'server', name: entry.slice('server '.length) };
  if (entry === 'sign-in') return { kind: 'signin' };
  if (entry === 'notifications') return { kind: 'notifications' };
  return { kind: 'other', text: entry };
}

/**
 * A Google account added from the catalog: a container of the installation that listens on its own loopback port, named by `hosted`. It is a
 * connector a person added and manages like any other, though its address is not HTTPS; the installation's other services on that kind of address are not.
 */
export const isHostedAccount = (server: Server): boolean =>
  server.hosted?.kind === 'google-workspace' &&
  server.transport?.kind === 'streamable-http' &&
  /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(server.transport?.url ?? '');

/**
 * A person's own WhatsApp or Telegram account: a container of the installation named by `hosted`. It is linked, signed out and removed through the
 * linked accounts service (the Connections page's rows), never by the Google wizard or the generic connector ops, so it is told apart from a Google account here.
 */
export const isMessagingAccount = (server: Server): boolean =>
  server.hosted?.kind === 'openwa' || server.hosted?.kind === 'telegram';

/** Where the head's image keeps the launcher of a PostgreSQL connector (`deploy/overlay/mcp`, the catalog's `postgres` entry states the same path). */
const DATABASE_LAUNCHER = '/app/mcp/postgres-launch.mjs';

/**
 * A PostgreSQL connector added from the catalog: a process of the head's image started over stdio on the launcher, with its connection in one credential.
 * It is a connector a person added and manages like any other, though it has no address; any other command the installation runs is not.
 */
export const isDatabaseConnector = (server: Server): boolean => {
  const transport = server.transport;
  return (
    transport?.kind === 'stdio' &&
    transport.command === 'node' &&
    Array.isArray(transport.args) &&
    transport.args[0] === DATABASE_LAUNCHER &&
    typeof transport.env === 'object' &&
    transport.env !== null &&
    Object.keys(transport.env).length === 1
  );
};

/** A connector a person added from the head: plain HTTPS, a PostgreSQL database or a Google account of the installation. Everything else is the installation's own and is shown, not edited. A stub the service sends for a connector a person added for themselves (`personal`: a name and an owner, no transport) is not one an administrator manages. */
export const isHeadConnector = (server: Server): boolean =>
  server.personal !== true &&
  ((server.transport?.kind === 'streamable-http' &&
    /^https:\/\//.test(server.transport?.url ?? '')) ||
    isHostedAccount(server) ||
    isDatabaseConnector(server));

/**
 * What a connector's logo is looked up by: a mark the tenant gave the server (`servers[].logo`) first, answered by the head; else one of Vera's own tools (memory, dispatch, pages, ...) is an icon of the head's own icon set, chosen by
 * what the server is (`ownToolOf`), never by a name the person gave it; a database wears the catalog's PostgreSQL mark, and a WhatsApp or Telegram account the
 * catalog's own; every other connector is asked of the head by its name, which answers with the official mark of the service it recognises (by its catalog
 * entry, its address, its package, its hosted kind or because it is a browser mount), else the icon its server declares or its host's favicon, else
 * the letter mark.
 */
export const connectorLogo = (server: Server): LogoRef | null => {
  // A mark the tenant gave the server (`servers[].logo`) wins over every other rule: the head answers with that file.
  const tenantLogo = typeof server.logo === 'string';
  const tool = tenantLogo ? null : ownToolOf(server);
  if (tool !== null) return { kind: 'own', tool };
  if (!tenantLogo && isDatabaseConnector(server)) return { kind: 'catalog', id: 'postgres' };
  if (!tenantLogo && isMessagingAccount(server)) {
    return { kind: 'catalog', id: server.hosted?.kind === 'openwa' ? 'whatsapp' : 'telegram' };
  }
  return typeof server.name === 'string' && server.name !== '' && server.personal !== true
    ? { kind: 'connector', name: server.name }
    : null;
};

/** The host of a connector's address, for a line that says where it lives without the whole path. */
export function hostOf(server: Server): string {
  const url = server.transport?.url;
  if (typeof url !== 'string') return '';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The closed list of product capabilities (`src/tenant/capabilities.mjs`), in the order a person reads them. */
export const CAPABILITIES = [
  'settings.read',
  'settings.write',
  'credentials.write',
  'users.manage',
  'browser.use',
  'skills.create',
  'connectors.add_supported',
  'connectors.add_custom',
  'browsers.add',
  'secrets.write',
  'sharing',
  'sharing.guests',
  'sharing.public',
  'outside.connect',
  'desktop.use',
  'accounts.google',
  'accounts.services',
  'accounts.whatsapp',
  'accounts.telegram',
  'accounts.machine',
  'accounts.plan',
  'accounts.github',
  'accounts.key',
] as const;

/**
 * What a grant holds besides itself (`IMPLIED` in `src/tenant/capabilities.mjs`): `settings.write` holds the three
 * additions, and `browser.use` holds making a browser profile, so a role that has either is shown with those ticked and fixed.
 */
export const IMPLIED: Partial<Record<Capability, readonly Capability[]>> = {
  'settings.write': ['connectors.add_supported', 'connectors.add_custom', 'browsers.add'],
  'browser.use': ['browsers.add'],
};

/** The grant among `held` that already holds `capability`, or undefined (the first in the list's order). */
export const heldBy = (capability: Capability, held: readonly string[]): Capability | undefined =>
  CAPABILITIES.find((grant) => held.includes(grant) && IMPLIED[grant]?.includes(capability));

export type Capability = (typeof CAPABILITIES)[number];

const CAPABILITY_KEYS = {
  'settings.read': [
    'com_tenant_settings_cap_settings_read',
    'com_tenant_settings_cap_settings_read_help',
  ],
  'settings.write': [
    'com_tenant_settings_cap_settings_write',
    'com_tenant_settings_cap_settings_write_help',
  ],
  'credentials.write': [
    'com_tenant_settings_cap_credentials_write',
    'com_tenant_settings_cap_credentials_write_help',
  ],
  'users.manage': [
    'com_tenant_settings_cap_users_manage',
    'com_tenant_settings_cap_users_manage_help',
  ],
  'browser.use': [
    'com_tenant_settings_cap_browser_use',
    'com_tenant_settings_cap_browser_use_help',
  ],
  'skills.create': [
    'com_tenant_settings_cap_skills_create',
    'com_tenant_settings_cap_skills_create_help',
  ],
  'connectors.add_supported': [
    'com_tenant_settings_cap_connectors_add_supported',
    'com_tenant_settings_cap_connectors_add_supported_help',
  ],
  'connectors.add_custom': [
    'com_tenant_settings_cap_connectors_add_custom',
    'com_tenant_settings_cap_connectors_add_custom_help',
  ],
  'browsers.add': [
    'com_tenant_settings_cap_browsers_add',
    'com_tenant_settings_cap_browsers_add_help',
  ],
  'secrets.write': [
    'com_tenant_settings_cap_secrets_write',
    'com_tenant_settings_cap_secrets_write_help',
  ],
  sharing: ['com_tenant_settings_cap_sharing', 'com_tenant_settings_cap_sharing_help'],
  'sharing.guests': [
    'com_tenant_settings_cap_sharing_guests',
    'com_tenant_settings_cap_sharing_guests_help',
  ],
  'sharing.public': [
    'com_tenant_settings_cap_sharing_public',
    'com_tenant_settings_cap_sharing_public_help',
  ],
  'outside.connect': [
    'com_tenant_settings_cap_outside_connect',
    'com_tenant_settings_cap_outside_connect_help',
  ],
  'desktop.use': [
    'com_tenant_settings_cap_desktop_use',
    'com_tenant_settings_cap_desktop_use_help',
  ],
  'accounts.google': [
    'com_tenant_settings_cap_accounts_google',
    'com_tenant_settings_cap_accounts_google_help',
  ],
  'accounts.services': [
    'com_tenant_settings_cap_accounts_services',
    'com_tenant_settings_cap_accounts_services_help',
  ],
  'accounts.whatsapp': [
    'com_tenant_settings_cap_accounts_whatsapp',
    'com_tenant_settings_cap_accounts_whatsapp_help',
  ],
  'accounts.telegram': [
    'com_tenant_settings_cap_accounts_telegram',
    'com_tenant_settings_cap_accounts_telegram_help',
  ],
  'accounts.machine': [
    'com_tenant_settings_cap_accounts_machine',
    'com_tenant_settings_cap_accounts_machine_help',
  ],
  'accounts.plan': [
    'com_tenant_settings_cap_accounts_plan',
    'com_tenant_settings_cap_accounts_plan_help',
  ],
  'accounts.github': [
    'com_tenant_settings_cap_accounts_github',
    'com_tenant_settings_cap_accounts_github_help',
  ],
  'accounts.key': [
    'com_tenant_settings_cap_accounts_key',
    'com_tenant_settings_cap_accounts_key_help',
  ],
} as const satisfies Record<Capability, readonly [TranslationKeys, TranslationKeys]>;

/** The locale key of a capability's one-line name (`''`) and of its sentence of help (`'_help'`). */
export const capKey = (capability: Capability, suffix: '' | '_help' = '') =>
  CAPABILITY_KEYS[capability][suffix === '' ? 0 : 1];

/** The schema node at a concrete path: properties by name, `items` for an index, a union's first arm that has the key. */
export function nodeAt(schema: SchemaNode | undefined, path: Path): SchemaNode | undefined {
  let node = schema;
  for (const key of path) {
    if (!node) return undefined;
    const arms = node.anyOf ? [node, ...node.anyOf] : [node];
    node =
      typeof key === 'number'
        ? arms.map((a) => a.items).find(Boolean)
        : arms
            .map(
              (a) =>
                a.properties?.[key] ??
                // A map keyed by a name the person chose (the palette's hues) describes every entry by one node.
                (typeof a.additionalProperties === 'object' ? a.additionalProperties : undefined),
            )
            .find(Boolean);
  }
  return node;
}

export const listItemName = (
  config: Record<string, any>,
  list: string,
  index: number,
  lang: string,
): string => {
  const item = (config?.[list] ?? [])[index] as Record<string, any> | undefined;
  if (!item) return `${index + 1}`;
  if (list === 'voices') return voiceLabel(item, lang);
  if (list === 'servers') return serverTitle(item, lang);
  return String(item.name ?? index + 1);
};

/**
 * A changed path in the administrator's words, for the review: the schema's own label, preceded by the voice, connector or role
 * it belongs to ("Vera: Name"), never `voices[0].label`. A path the schema has no label for falls back to its last key.
 */
export function describePath(
  schema: SchemaNode | undefined,
  config: Record<string, any>,
  path: Path,
  lang: string,
): string {
  const meta = nodeAt(schema, path)?.['x-vera'];
  const own = meta?.label ? textOf(meta.label, lang) : String(path[path.length - 1]);
  const [list, index] = path;
  // A provider's own fields are named by the provider ("Anthropic: Name"), never by their place in the list.
  if (list === 'models' && path[1] === 'providers' && typeof path[2] === 'number') {
    return `${String(config?.models?.providers?.[path[2]]?.label ?? path[2] + 1)}: ${own}`;
  }
  if ((list === 'voices' || list === 'servers' || list === 'roles') && typeof index === 'number') {
    return `${listItemName(config, list, index, lang)}: ${own}`;
  }
  return own;
}
