import { isDatabaseConnector, readableName } from '../labels';
import type { ChangeRequest, CredentialRow } from '../types';

/**
 * The Connectors area's pure logic: the names a connector gets from what the person types, the checks on its address, and the two
 * requests the area sends at once (add, remove). No React, so every rule here is unit tested; the service still judges each one.
 */

/** The lowercase-hyphen name the configuration refers to a server by (voices and approval lists use it). */
export const SERVER_NAME = /^[a-z][a-z0-9-]{1,39}$/;
/** The name a connector's key is stored under; the service refuses any other shape for a key created from the head. */
export const CREDENTIAL_REF = /^CONN_[A-Z0-9_]{1,50}$/;
/** The fork's own rule for the name it shows a server by: letters, digits, spaces, hyphens and apostrophes. */
const TITLE_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}'\u2019 -]*$/u;

const MAX_SERVER_NAME = 40;
const MAX_REF_BODY = 50;

/** A name as the person typed it, tidied: no edge spaces, runs of spaces as one. */
export const tidyTitle = (title: string): string => title.trim().replace(/\s+/g, ' ');

/** The server name a friendly name becomes: ASCII letters and digits joined by single hyphens, starting with a letter. */
export function slugOf(title: string): string {
  const base = title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const lettered = /^[a-z]/.test(base) || base === '' ? base : `c-${base}`;
  return lettered.slice(0, MAX_SERVER_NAME).replace(/-+$/, '');
}

/** `base`, or `base-2`, `base-3`, ... the first one `taken` does not have, kept inside the length limit. */
function firstFree(base: string, taken: ReadonlySet<string>, join: string, max: number): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const tail = `${join}${n}`;
    const candidate = `${base.slice(0, max - tail.length)}${tail}`.replace(/-+(?=-\d+$)/, '');
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * The server name for a friendly name, unique among `taken`; the empty string when the name holds fewer than two letters or
 * digits from A to Z (the person is asked for more, in words).
 */
export function serverNameFor(title: string, taken: readonly string[]): string {
  const base = slugOf(title);
  if (base.length < 2) return '';
  return firstFree(base, new Set(taken), '-', MAX_SERVER_NAME);
}

/** What a generated credential name ends in: the one key of a connector, the two halves of an app registered with its vendor, or the connection of a database (LOR-834). */
export type RefPart = 'KEY' | 'CLIENT_ID' | 'CLIENT_SECRET' | 'CONNECTION';

/**
 * The credential name for a connector: `CONN_<NAME>_KEY` in capitals (`_CLIENT_ID` and `_CLIENT_SECRET` for an app the vendor registered),
 * unique among `taken` (`_2`, `_3` when it exists). Generated, never typed and never shown: the person only ever sees "the key".
 */
export function credentialRefFor(
  serverName: string,
  taken: readonly string[],
  part: RefPart = 'KEY',
): string {
  const body = serverName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const used = new Set(taken);
  for (let n = 1; ; n += 1) {
    const tail = n === 1 ? `_${part}` : `_${part}_${n}`;
    const candidate = `CONN_${body.slice(0, MAX_REF_BODY - tail.length)}${tail}`;
    if (!used.has(candidate)) return candidate;
  }
}

export type TitleProblem = 'empty' | 'chars' | 'short';

/** Why a friendly name cannot be used, or null. `empty` is not worth a message: the person has not typed yet. */
export function titleProblem(raw: string): TitleProblem | null {
  const title = tidyTitle(raw);
  if (title === '') return 'empty';
  if (!TITLE_PATTERN.test(title)) return 'chars';
  if (slugOf(title).length < 2) return 'short';
  return null;
}

export type AddressProblem = 'empty' | 'space' | 'scheme' | 'malformed' | 'userinfo';

/**
 * Why an address cannot be used, or null. Only what a person can see at a glance is judged here (https, no spaces, a real
 * address, no user name or password in it); whether the host is a public one is the service's call, with its own reason.
 */
export function addressProblem(raw: string): AddressProblem | null {
  const text = raw.trim();
  if (text === '') return 'empty';
  if (/\s/.test(text)) return 'space';
  if (!/^https:\/\//.test(text)) return 'scheme';
  if (/^https:\/\/[^/?#]*@/.test(text)) return 'userinfo';
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return 'malformed';
  }
  if (parsed.protocol !== 'https:' || parsed.hostname === '') return 'malformed';
  if (parsed.username !== '' || parsed.password !== '') return 'userinfo';
  return null;
}

const HOST_NOISE = new Set(['www', 'mcp', 'api', 'app', 'server', 'mcp-server', 'connect']);
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);

/**
 * A name proposed for a connector from its host, when the server names itself nothing usable: `mcp.example-tracker.com` is
 * "Example Tracker". The person edits it; the service refuses nothing about it that `titleProblem` does not already say.
 */
export function titleFromHost(host: string): string {
  const labels = host
    .toLowerCase()
    .replace(/:\d+$/, '')
    .split('.')
    .filter((label) => label !== '');
  if (labels.length > 1) labels.pop();
  while (labels.length > 1 && SECOND_LEVEL.has(labels[labels.length - 1])) labels.pop();
  while (labels.length > 1 && HOST_NOISE.has(labels[0])) labels.shift();
  return readableName(labels[labels.length - 1] ?? host);
}

/** The host of an address, for a sentence that says where a connector lives. */
export function hostOfAddress(raw: string): string {
  try {
    return new URL(raw.trim()).host;
  } catch {
    return raw.trim();
  }
}

type Config = Record<string, any>;

/**
 * The credential a head connector signs in with, or null when it needs none: its key, or (LOR-834) the one credential that holds the
 * connection of a database connector, which its launcher reads from its environment.
 */
export const credentialRefOf = (server: Config): string | null => {
  if (server.auth?.kind === 'header' && typeof server.auth.ref === 'string') return server.auth.ref;
  const held = isDatabaseConnector(server) ? Object.values(server.transport.env)[0] : null;
  return typeof held === 'string' ? held : null;
};

/**
 * `person`: each person signs in with their own account (OAuth), so there is no key to keep here. `account`: a Google account of the installation
 * (LOR-800), signed in once for the account itself, with its client file kept by the service and no key of the page's to manage.
 */
export type KeyStatus = 'set' | 'unset' | 'none' | 'person' | 'account';

/** Whether a connector's key is saved, missing, not needed at all, or replaced by each person's own sign-in. */
export function keyStatus(server: Config, rows: readonly CredentialRow[]): KeyStatus {
  if (server.hosted?.kind === 'google-workspace') return 'account';
  if (server.auth?.kind === 'oauth' || server.auth?.kind === 'oauth-user') return 'person';
  const ref = credentialRefOf(server);
  if (ref === null) return 'none';
  return rows.find((row) => row.ref === ref)?.set === true ? 'set' : 'unset';
}

/** Every credential name that exists, from both the listed rows and the configuration's own map. */
export const existingRefs = (rows: readonly CredentialRow[], config: Config): string[] => [
  ...new Set([...rows.map((row) => row.ref), ...Object.keys(config.credentials ?? {})]),
];

/** The voices (by index) that mount a connector, from the configuration alone. */
export const voiceIndexesUsing = (config: Config, name: string): number[] =>
  (config.voices ?? []).flatMap((voice: Config, index: number) =>
    (voice.servers ?? []).includes(name) ? [index] : [],
  );

/** A tool's name as words: `create_issue` is "Create issue". */
export function toolLabel(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words === '' ? name : words.charAt(0).toUpperCase() + words.slice(1);
}

/** A pattern in an approval list (`create_*`) rather than one tool's name. */
export const isPattern = (value: string): boolean => /[*?[\]{}]/.test(value);

// ---- the tools a connector runs unasked ------------------------------------------------------------------------------

/**
 * A tool name that would read as a pattern in `readTools` (`*`, `?`, a class, a brace, a group, a negation, an escape). A pattern in that
 * list is how a catalog entry names a family of tools; a tool whose own name holds one of these characters would, written there, name
 * other tools too. The wizard never writes such a name: the tool stays on "Asks first" and says why.
 */
export const hasGlobCharacter = (name: string): boolean => /[*?[\]{}()!\\]/.test(name);

export type Gate = 'free' | 'asks';

/**
 * The `readTools` of a custom connector: exactly the names left on "Runs freely", each once, in the order given. A name holding a pattern
 * character is never written (see `hasGlobCharacter`), so what the list names is what the person ticked and nothing more.
 */
export function readToolsOf(free: readonly string[]): string[] {
  return [...new Set(free)].filter((name) => name !== '' && !hasGlobCharacter(name));
}

/** Where a tool stands: the person's own change wins, then what the service proposed; a tool it cannot write as itself always asks. */
export function gateOf(
  name: string,
  proposal: Readonly<Record<string, Gate>>,
  moved: { free: readonly string[]; ask: readonly string[] },
): Gate {
  if (hasGlobCharacter(name)) return 'asks';
  if (moved.ask.includes(name)) return 'asks';
  if (moved.free.includes(name)) return 'free';
  return proposal[name] === 'free' ? 'free' : 'asks';
}

/** The moves from what the service proposed that a new choice for one tool makes: only the differences are kept (they go in the address). */
export function moveTool(
  name: string,
  next: Gate,
  proposal: Readonly<Record<string, Gate>>,
  moved: { free: readonly string[]; ask: readonly string[] },
): { free: string[]; ask: string[] } {
  const free = moved.free.filter((n) => n !== name);
  const ask = moved.ask.filter((n) => n !== name);
  const proposed: Gate = proposal[name] === 'free' ? 'free' : 'asks';
  if (next !== proposed) (next === 'free' ? free : ask).push(name);
  return { free, ask };
}

// ---- voices ------------------------------------------------------------------------------------------------------------

/**
 * A voice that works for one of the installation's clients (`voices[].client`, LOR-934): a connector added to it would sit beside a different client's tools.
 * The tenant's servers are not read any more (what makes a voice a client's is its own field, not the memory server it mounts); the callers' signature is unchanged.
 */
export function isClientVoice(voice: Config, _servers: readonly Config[]): boolean {
  return typeof voice.client === 'string' && voice.client !== '';
}

/**
 * The voices a new connector is ticked on until the person says otherwise: the soft-default voice, else the first, and never a client's.
 * Empty when every voice is a client's: the step then asks for a tick.
 */
export function defaultVoiceIds(voices: readonly Config[], servers: readonly Config[]): string[] {
  const open = voices.filter((voice) => !isClientVoice(voice, servers));
  const first = open.find((voice) => voice.softDefault === true) ?? open[0];
  return first ? [String(first.id)] : [];
}

// ---- the requests --------------------------------------------------------------------------------------------------------

/** How the new connector signs in, with what the person typed for it (a key, or the two halves of an app registered with the vendor). */
export type NewAuth =
  | { kind: 'none' }
  /** The vendor registers the client itself (dynamic client registration): nothing to store. */
  | { kind: 'oauth' }
  | { kind: 'key'; header: string; scheme: string; ref: string; key: string }
  | {
      kind: 'app';
      authorizationUrl: string;
      tokenUrl: string;
      scope?: string;
      clientIdRef: string;
      clientSecretRef: string;
      clientId: string;
      clientSecret: string;
    };

/**
 * Who the new connector is mounted on. Settings names the voices that use it (a connector no voice mounts is refused by the service, so one
 * is always named). A person's own connector (the Connections page) names none and sends no operation on a voice at all: the service
 * mounts it on the voices that person may use.
 */
export type Mounting = { personal?: false; voices: number[] } | { personal: true };

/** The mounting a wizard sends: the voices ticked, or none when it runs for a person's own connections. */
export const mountingFor = (personal: boolean, voices: number[]): Mounting =>
  personal ? { personal: true } : { voices };

/** The voice operations of a mounting: the server's name on each chosen voice, and none for a person's own connector. */
export function mountOps(mounting: Mounting, name: string): ChangeRequest['ops'] {
  if (mounting.personal === true) return [];
  if (mounting.voices.length === 0) throw new Error('a connector needs at least one voice');
  return mounting.voices.map((voice) => ({
    op: 'append' as const,
    path: ['voices', voice, 'servers'],
    value: name,
  }));
}

type AddFields = {
  /** The friendly name, shown as the connector's title. */
  title: string;
  /** The server name from `serverNameFor`. */
  name: string;
  url: string;
  auth: NewAuth;
  /**
   * What runs unasked: names or globs of the tools that only read. Every other tool of the server asks first (`gateUnclassified`), so a
   * tool the server adds later asks until somebody allows it.
   */
  readTools: string[];
  revision: string;
};

export type AddInput = AddFields & Mounting;

/** The auth of the server entry for a new connector: names of credentials only, never a value. */
function serverAuth(auth: NewAuth): Record<string, unknown> {
  switch (auth.kind) {
    case 'none':
      return { kind: 'none' };
    case 'oauth':
      return { kind: 'oauth' };
    case 'key':
      return { kind: 'header', header: auth.header, ref: auth.ref, scheme: auth.scheme };
    case 'app':
      return {
        kind: 'oauth',
        authorizationUrl: auth.authorizationUrl,
        tokenUrl: auth.tokenUrl,
        clientIdRef: auth.clientIdRef,
        clientSecretRef: auth.clientSecretRef,
        ...(auth.scope ? { scope: auth.scope } : {}),
      };
  }
}

/** The credentials a new connector stores: their names and what each is for. */
const secretsOf = (auth: NewAuth): Array<{ ref: string; value: string }> => {
  if (auth.kind === 'key') return [{ ref: auth.ref, value: auth.key.trim() }];
  if (auth.kind === 'app') {
    return [
      { ref: auth.clientIdRef, value: auth.clientId.trim() },
      { ref: auth.clientSecretRef, value: auth.clientSecret.trim() },
    ];
  }
  return [];
};

/**
 * The server entry a wizard adds. Every field is one of the ones the service recognises for a connector from the list
 * (`connector-catalog`), so a catalog connector added here reads as "supported" afterwards and a custom one as custom.
 */
export function newServer(input: Omit<AddFields, 'revision'>): Record<string, unknown> {
  const { name } = input;
  return {
    name,
    title: tidyTitle(input.title),
    transport: { kind: 'streamable-http', url: input.url.trim() },
    auth: serverAuth(input.auth),
    chatMenu: false,
    timeout: 60000,
    identity: name,
    approval: { ask: [], deny: [] },
    writeTools: [],
    gateUnclassified: true,
    readTools: input.readTools,
  };
}

/**
 * The one change that adds a connector: its credentials' entries, the server, and the server on every chosen voice, with the values
 * beside it. Voices only: a role's reach is people management's. A connector no voice mounts is refused by the service, so a voice is
 * always named; a person's own connector (`personal: true`) names none and carries no voice operation, the service mounts it.
 */
export function buildAddRequest(input: AddInput): ChangeRequest {
  const { name } = input;
  // Checked first: a Settings request with no voice is refused here, before anything is built.
  const mount = mountOps(input, name);
  const secrets = secretsOf(input.auth);
  return {
    ops: [
      ...secrets.map(({ ref }) => ({
        op: 'set' as const,
        path: ['credentials', ref],
        value: `${ref.toLowerCase()}.secret`,
      })),
      { op: 'append' as const, path: ['servers'], value: newServer(input) },
      ...mount,
    ],
    credentials: secrets.map(({ ref, value }) => ({ ref, action: 'set' as const, value })),
    expectedRevision: input.revision,
  };
}

/**
 * The one change that removes a connector: its mount on every voice that has it, the server itself and, when it has a key of its
 * own, the key's entry and value. The voices go first and the server by its index after them, so no index shifts under an
 * operation that comes later. The service decides whether the result is allowed. A person's own connector (`personal`) carries no voice
 * operation: the service unmounts it itself.
 */
export function buildRemoveRequest(
  config: Config,
  name: string,
  revision: string,
  personal = false,
): ChangeRequest {
  const servers: Config[] = config.servers ?? [];
  const index = servers.findIndex((server) => server.name === name);
  if (index < 0) throw new Error(`there is no connector named ${name}`);
  const ref = credentialRefOf(servers[index]);
  const hasKey = ref !== null && Object.hasOwn(config.credentials ?? {}, ref);
  const unmount = personal
    ? []
    : voiceIndexesUsing(config, name).map((voice) => ({
        op: 'set' as const,
        path: ['voices', voice, 'servers'],
        value: (config.voices[voice].servers as string[]).filter((mounted) => mounted !== name),
      }));
  return {
    ops: [
      ...unmount,
      { op: 'unset' as const, path: ['servers', index] },
      ...(hasKey ? [{ op: 'unset' as const, path: ['credentials', ref] }] : []),
    ],
    credentials: hasKey ? [{ ref, action: 'remove' }] : [],
    expectedRevision: revision,
  };
}
