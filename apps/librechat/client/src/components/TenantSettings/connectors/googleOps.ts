import type { ChangeRequest } from '../types';
import { errorCode } from '../browsers/cookieFile';
import { mountOps, serverNameFor, slugOf, tidyTitle, titleProblem } from './ops';
import type { Mounting } from './ops';
import type { BrowserProfile } from '../useBrowsers';
import type { CatalogEntry } from './wizard/api';

/**
 * The Google account wizard's pure logic (LOR-800): the address and short name a person types, the server name they become, the checks on
 * the client file Google gives (done before it leaves the page), the one server and the one change the wizard sends, which step the
 * address and the installation's state put the person on, and what leaving does. No React, so every rule here is unit tested; the
 * service still judges each one.
 */

export const GOOGLE_STEPS = ['choose', 'google', 'who', 'add', 'signin', 'check'] as const;
export type GoogleStep = (typeof GOOGLE_STEPS)[number];

/** Every Google account's server name starts with this: it is how the installation's own list tells them apart. */
export const SERVER_PREFIX = 'gws-';

/** What the person typed for the account's address, tidied: no edge spaces, lower case (a Google address is not case sensitive). */
export const normalEmail = (raw: string): string => raw.trim().toLowerCase();

export type EmailProblem = 'empty' | 'bad';

const LOCAL_PART = /^[^\s@]{1,64}$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Why an address cannot be used, or null. `empty` is not worth a message: the person has not typed yet. */
export function emailProblem(raw: string): EmailProblem | null {
  const text = normalEmail(raw);
  if (text === '') return 'empty';
  const at = text.lastIndexOf('@');
  if (at < 1 || text.length > 254) return 'bad';
  return LOCAL_PART.test(text.slice(0, at)) && DOMAIN.test(text.slice(at + 1)) ? null : 'bad';
}

/** The short name offered for an address: the part before the @ as words, capitalised (`ada.king@x.org` is "Ada king"). */
export function defaultLabel(email: string): string {
  const local = email.trim().split('@')[0] ?? '';
  const words = local.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The server name of an account: `gws-` and the short name as a slug, unique among every server of the installation (`taken`), or the
 * empty string when the short name is unusable. The prefix goes in before the uniqueness check, so `gws-work` taken makes `gws-work-2`.
 */
export function googleServerName(label: string, taken: readonly string[]): string {
  const title = tidyTitle(label);
  if (titleProblem(title) !== null || slugOf(title).length < 2) return '';
  return serverNameFor(`${SERVER_PREFIX}${title}`, taken);
}

/** The port the next account listens on, or null when the installation has no free one left (or the service did not say). */
export function portFor(
  nextPort: number | null | undefined,
  ports: { from: number; to: number },
): number | null {
  return typeof nextPort === 'number' &&
    Number.isInteger(nextPort) &&
    nextPort >= ports.from &&
    nextPort <= ports.to
    ? nextPort
    : null;
}

// ---- the client file ----------------------------------------------------------------------------------------------------

/** A client file is a few hundred bytes; anything much bigger is not the file Google gives. */
export const MAX_CLIENT_FILE_BYTES = 64 * 1024;

export type ClientFileProblem = 'not_json' | 'not_desktop' | 'no_client';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const hasText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';

/**
 * What is wrong with the file, from its text alone, or null. The file of a Desktop app has an `installed` section with a client id and a
 * client secret; a web app's has `web` and Google would not accept the redirect the sign-in uses, so it is refused with its own reason.
 * The text is only read here: nothing of it is returned, so no problem can carry it to a screen or a log.
 */
export function clientFileProblem(text: string): ClientFileProblem | null {
  if (text.length > MAX_CLIENT_FILE_BYTES) return 'not_json';
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'not_json';
  }
  if (!isObject(parsed)) return 'no_client';
  const installed = parsed.installed;
  if (isObject(installed) && hasText(installed.client_id) && hasText(installed.client_secret)) {
    return null;
  }
  if (isObject(parsed.web)) return 'not_desktop';
  return 'no_client';
}

/** A problem the service named for the file (`PUT /v1/google-accounts/client`), as the same kinds the page words; null for any other answer. */
export function clientProblemOfError(error: unknown): ClientFileProblem | 'bad_server' | null {
  const code = errorCode(error);
  return code === 'not_json' ||
    code === 'not_desktop' ||
    code === 'no_client' ||
    code === 'bad_server'
    ? code
    : null;
}

// ---- the server and the change -------------------------------------------------------------------------------------------

export type HostedInput = {
  /** The server name from `googleServerName`. */
  name: string;
  /** The short name: the title is "Google Workspace <label>". */
  label: string;
  email: string;
  /** The port from the service's `nextPort`. */
  port: number;
  /** The catalog's `auth.hosted` (`google-workspace`). */
  hosted: string;
  /** Names of the tools that only read; every other tool asks first. */
  readTools: string[];
};

/** The name of the client file the account's server names: the service stores it under this name when the file is put for `name`. */
export const clientFileFor = (name: string): string => `google-client-${name}.secret`;

/** The server entry the wizard adds for an account: exactly what the catalog's own `serverFor` makes, so it reads as supported afterwards. */
export function newHostedServer(input: HostedInput): Record<string, unknown> {
  const { name } = input;
  return {
    name,
    title: `Google Workspace ${tidyTitle(input.label)}`,
    transport: { kind: 'streamable-http', url: `http://127.0.0.1:${input.port}/mcp` },
    auth: { kind: 'none' },
    chatMenu: false,
    timeout: 60000,
    identity: normalEmail(input.email),
    fileLinks: ['/attachments/'],
    hosted: {
      kind: input.hosted,
      clientFile: clientFileFor(name),
      email: normalEmail(input.email),
    },
    approval: { ask: [], deny: [] },
    writeTools: [],
    gateUnclassified: true,
    readTools: input.readTools,
  };
}

/**
 * The one change that adds an account: the server, and its name on every chosen voice (none for a person's own account, `personal: true`: the
 * service mounts it). No credential travels in it: the client file went through its own call the moment it was chosen.
 */
export function buildHostedAddRequest(
  input: HostedInput & { revision: string } & Mounting,
): ChangeRequest {
  const mount = mountOps(input, input.name);
  if (emailProblem(input.email) !== null) throw new Error('a Google account needs its address');
  return {
    ops: [{ op: 'append', path: ['servers'], value: newHostedServer(input) }, ...mount],
    expectedRevision: input.revision,
  };
}

/**
 * The address parameters a card picked on the first step sets. A card of the list is named after its id; a Google account is named on the
 * next step, from its short name, so no name is kept for it here. Whatever an earlier choice left behind goes.
 */
export function choosePatch(
  entry: Pick<CatalogEntry, 'id' | 'auth'>,
  taken: readonly string[],
): Record<string, string | null> {
  return {
    catalog: entry.id,
    server:
      entry.auth.kind === 'hosted' || entry.auth.kind === 'messaging'
        ? null
        : serverNameFor(entry.id, taken) || entry.id,
    voice: null,
    email: null,
    label: null,
    flow: null,
    step: 'choose',
  };
}

// ---- where the person is --------------------------------------------------------------------------------------------------

export type ResolveInput = {
  /** The step the address names (`choose` when it names none). */
  asked: GoogleStep;
  /** The catalog has not answered yet: the asked step stands. */
  loading: boolean;
  /** The change is on its way: the step that sent it stays until the answer comes. */
  busy: boolean;
  /** The server is in the configuration, or the address holds the job that adds it. */
  applied: boolean;
  /** The catalog entry of this run is known (and is a hosted one). */
  entry: boolean;
  /** The person holds `credentials.write`: the client file is a credential. */
  canKeys: boolean;
  /** The client file is saved under the server the address names. */
  clientSaved: boolean;
  /** The address and the short name are fine and the server has its name. */
  formReady: boolean;
  /** At least one voice is chosen. */
  whoReady: boolean;
};

const before = (a: GoogleStep, b: GoogleStep): boolean =>
  GOOGLE_STEPS.indexOf(a) < GOOGLE_STEPS.indexOf(b);

/**
 * The step to draw. Before the change is sent, a step is open only when what it needs from the earlier ones is in place (the account's
 * address and name and its saved client file, then a voice), so an address typed by hand or left over from before lands on the first
 * step that is not done. Once it is applied the person is past all of that: the asked step stands, and a step before the sign-in
 * lands on the sign-in (the account is added and is not yet signed in, as far as the page knows).
 */
export function resolveStep(input: ResolveInput): GoogleStep {
  const { asked } = input;
  if (input.busy) return 'add';
  if (input.applied) return before(asked, 'add') ? 'signin' : asked;
  if (input.loading) return asked;
  if (!input.entry || !input.canKeys || asked === 'choose') return 'choose';
  if (!input.clientSaved || !input.formReady || asked === 'google') return 'google';
  if (!input.whoReady) return 'who';
  return asked === 'signin' || asked === 'check' ? 'add' : asked;
}

/**
 * The client file's server names that leaving would remove: the one saved under this run, when the account was not added. `applied`
 * keeps it (the account uses it). `null` when there is nothing to remove.
 */
export function leftBehind(saved: string | null, applied: boolean): string | null {
  return applied || saved === null || saved === '' ? null : saved;
}

// ---- the sign-in ---------------------------------------------------------------------------------------------------------

/**
 * Whether a browser profile is signed in to Google as exactly `email`: one of its sign-ins, detected from the browser or confirmed by the person (never
 * the unknown ones, and never an operator's list, which is not a proof), names Google and carries that address. The address is compared without case
 * and as a whole word, so `ada@example.org` is not found in `xada@example.org` or `ada@example.org.uk`. The label is read with the address taken out,
 * so an address that itself says `gmail` never makes another site's sign-in a Google one.
 */
export function signedInToGoogleAs(
  profile: Pick<BrowserProfile, 'accounts'>,
  email: string,
): boolean {
  const wanted = normalEmail(email);
  if (wanted === '') return false;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const whole = new RegExp(`(?<![a-z0-9._%+-])${escaped}(?![a-z0-9_%+-]|\\.[a-z0-9])`, 'gi');
  return profile.accounts.some((account) => {
    if (account.unknown === true) return false;
    if (account.source !== 'detected' && account.source !== 'confirmed') return false;
    whole.lastIndex = 0;
    if (!whole.test(account.label)) return false;
    // The service's own name (`Google (...)`, `Google Workspace`, `Gmail`), or a Google site, as the entry's site or as the label's own text
    // (`accounts.google.com (...)`): a word that merely contains `google` (`notgoogle.com`, `Not Google`) is not Google.
    const named = account.label.replace(whole, '').replace(/[()]/g, '').trim();
    const googleSite = (host: string) => /(^|\.)(google|googlemail|gmail)\.com$/i.test(host);
    return /^(google|gmail)\b/i.test(named) || googleSite(named) || googleSite(account.host ?? '');
  });
}

/**
 * The profile a Google sign-in opens on, among the browsers the list gives the person: one they may manage that is theirs (or the installation's own, with
 * no owner) and is already signed in to Google as `email`. Several: one that nobody is using now, then one that is running, then by name, so the choice does
 * not move between two reads of the list. `undefined` when there is none: the sign-in then goes through the person's own browser.
 */
export function profileSignedInTo(
  profiles: readonly BrowserProfile[],
  email: string,
): BrowserProfile | undefined {
  const RANK = { 'signing-in': 2, up: 0, down: 1 } as const;
  const rank = (profile: BrowserProfile): number => RANK[profile.state];
  return profiles
    .filter(
      (profile) =>
        profile.canManage &&
        (profile.mine || profile.owner === null) &&
        signedInToGoogleAs(profile, email),
    )
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))[0];
}

/**
 * Why a sign-in that is over did not finish, as the word the page has a sentence for: the flow's own code when it has one, else what became of it. A
 * `signed-in` flow has no reason.
 */
export function flowReason(flow: {
  status: string;
  code: string | null;
}): 'cancelled' | 'expired' | string | null {
  if (flow.status === 'signed-in' || flow.status === 'waiting' || flow.status === 'linking')
    return null;
  if (flow.status === 'cancelled') return 'cancelled';
  return flow.code ?? (flow.status === 'expired' ? 'expired' : 'failed');
}
