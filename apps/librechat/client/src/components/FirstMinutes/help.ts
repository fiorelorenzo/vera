/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * What she can help with and the accounts for it, for one person: a row for each kind of help, holding only the products this
 * person has connected or may connect here and now. Pure: what the pages read goes in (`useHelp`).
 */
import type { MCPConnectionStatusResponse } from 'librechat-data-provider';
import type { CatalogEntry } from '~/components/TenantSettings/connectors/wizard/api';
import type { GoogleAccountsAnswer } from '~/components/TenantSettings/connectors/wizard/google';
import type { LinkedAnswer } from '~/components/TenantSettings/linked/ops';
import type { ConnectionsState } from '~/components/TenantSettings/types';
import type { Door } from '~/components/Connections/door';
import type { LogoRef } from '~/components/Logo';
import { ownSignIn, sharedSignIn } from '~/components/TenantSettings/connectors/signInState';
import { choosePatch } from '~/components/TenantSettings/connectors/googleOps';
import { keyStatus } from '~/components/TenantSettings/connectors/ops';
import { serverTitle } from '~/components/TenantSettings/labels';
import { reopenDoor } from '~/components/Connections/door';

/** The kinds of help and, for each, the catalog's products of it in the order they are named. */
const PRODUCTS = {
  mail: ['google-workspace'],
  messages: ['whatsapp', 'telegram', 'slack'],
  work: ['linear', 'atlassian', 'notion', 'asana', 'clickup', 'monday'],
  code: ['github', 'sentry'],
} as const;

export type HelpKind = keyof typeof PRODUCTS;
export const HELP_KINDS = Object.keys(PRODUCTS) as HelpKind[];

/** A catalog name that says two products in English, as the two names the person's language joins. */
const NAMES: Partial<Record<string, string[]>> = { atlassian: ['Jira', 'Confluence'] };

/** A connector a person only signs in to, told by its address where the catalog is not theirs to read. */
const HOSTS: Record<string, string> = {
  'mcp.linear.app': 'linear',
  'mcp.notion.com': 'notion',
  'mcp.slack.com': 'slack',
  'mcp.atlassian.com': 'atlassian',
  'mcp.asana.com': 'asana',
  'mcp.clickup.com': 'clickup',
  'mcp.monday.com': 'monday',
  'api.githubcopilot.com': 'github',
  'mcp.sentry.dev': 'sentry',
};

/** Where each wizard starts on a product already chosen; the plain connector's is `connect`. */
const FIRST_STEP: Partial<Record<CatalogEntry['auth']['kind'], string>> = {
  hosted: 'google',
  messaging: 'add',
};

export type HelpAction =
  | { type: 'wizard'; door: Door; extra: Record<string, string> }
  | { type: 'link'; server: string };

export type HelpProduct = {
  id: string;
  name: string;
  logo: LogoRef;
  connected: boolean;
  /** What a press starts; absent once connected, or where nothing is left to do. */
  action?: HelpAction;
};

export type HelpRow = { kind: HelpKind; products: HelpProduct[]; connected: boolean };

export type HelpSources = {
  state: ConnectionsState;
  /** The catalog this person may connect from; undefined where it is not theirs to read. */
  entries: CatalogEntry[] | undefined;
  google: GoogleAccountsAnswer | undefined;
  linked: LinkedAnswer | undefined;
  statuses: MCPConnectionStatusResponse['connectionStatus'] | undefined;
};

type Server = Record<string, any>;

function productOf(server: Server, entries: CatalogEntry[] | undefined): string | undefined {
  const listed = entries?.find((entry) => entry.added.includes(String(server.name)));
  if (listed) return listed.id;
  if (server.hosted?.kind === 'google-workspace') return 'google-workspace';
  if (server.hosted?.kind === 'openwa') return 'whatsapp';
  if (server.hosted?.kind === 'telegram') return 'telegram';
  try {
    return HOSTS[new URL(String(server.transport?.url)).host];
  } catch {
    return undefined;
  }
}

function isConnected(server: Server, { state, linked, statuses }: HelpSources): boolean {
  const name = String(server.name);
  if (server.hosted?.kind === 'openwa' || server.hosted?.kind === 'telegram') {
    return linked?.accounts.some((a) => a.server === name && a.state === 'linked') === true;
  }
  if (state.signIns.includes(name)) return sharedSignIn(statuses?.[name]) === 'connected';
  const key = keyStatus(server, state.credentials);
  if (key === 'set') return true;
  if (ownSignIn(key, state.connectorChecks?.[name]) === 'connected') return true;
  return key === 'person' && sharedSignIn(statuses?.[name]) === 'connected';
}

/** What a press does with a connector the person has, or may sign in to, and that is not connected yet. */
function finishing(server: Server, sources: HelpSources): HelpAction | undefined {
  const name = String(server.name);
  if (server.hosted?.kind === 'openwa' || server.hosted?.kind === 'telegram') {
    const account = sources.linked?.accounts.find((a) => a.server === name);
    return account?.canLink ? { type: 'link', server: name } : undefined;
  }
  const [door, extra] = reopenDoor(sources.state, name);
  return { type: 'wizard', door, extra };
}

/** The wizard on `entry` for a person who has none of it, where everything it takes is theirs; undefined otherwise. */
function adding(entry: CatalogEntry, sources: HelpSources): HelpAction | undefined {
  const { state, google, linked } = sources;
  /* A connector of one's own goes on a voice of one's own that works for no client. */
  if (!state.may.supported || state.voices?.some((voice) => !voice.client) !== true) {
    return undefined;
  }
  const canKeys = state.ownKeys === true || state.capabilities.includes('credentials.write');
  const kind = entry.auth.kind;
  if (kind !== 'oauth' && kind !== 'messaging' && !canKeys) return undefined;
  if (entry.auth.kind === 'hosted' && google?.enabled !== true) return undefined;
  if (entry.auth.kind === 'messaging') {
    const service = entry.auth.hosted === 'openwa' ? 'whatsapp' : 'telegram';
    if (linked?.may.add[service] !== true) return undefined;
    if (service === 'telegram' && linked.telegram.needsKey && !linked.telegram.canSaveKey) {
      return undefined;
    }
  }
  const taken = (state.config.servers ?? []).map((server: Server) => String(server.name));
  const extra = Object.fromEntries(
    Object.entries({ ...choosePatch(entry, taken), step: FIRST_STEP[kind] ?? 'connect' }).filter(
      (pair): pair is [string, string] => pair[1] !== null,
    ),
  );
  return { type: 'wizard', door: 'supported', extra };
}

export function helpRows(sources: HelpSources, lang: string): HelpRow[] {
  const { state, entries } = sources;
  const servers: Server[] = state.config.servers ?? [];
  const names = new Set([...state.mine, ...state.signIns]);
  const held = servers
    .filter((server) => names.has(String(server.name)))
    .map((server) => ({ server, id: productOf(server, entries) }));

  return HELP_KINDS.flatMap((kind) => {
    const products = PRODUCTS[kind].flatMap((id): HelpProduct[] => {
      const entry = entries?.find((each) => each.id === id);
      const own = held.filter((each) => each.id === id).map((each) => each.server);
      const connected = own.some((server) => isConnected(server, sources));
      let action: HelpAction | undefined;
      if (!connected && own.length > 0) action = finishing(own[0], sources);
      else if (!connected && entry) action = adding(entry, sources);
      if (!connected && !action) return [];
      const parts = entry && NAMES[id];
      const name = parts
        ? new Intl.ListFormat(lang).format(parts)
        : (entry?.name ?? serverTitle(own[0], lang));
      const logo: LogoRef = entry
        ? { kind: 'catalog', id: entry.id }
        : { kind: 'connector', name: String(own[0].name) };
      return [{ id, name, logo, connected, action }];
    });
    return products.length > 0
      ? [{ kind, products, connected: products.some((product) => product.connected) }]
      : [];
  });
}
