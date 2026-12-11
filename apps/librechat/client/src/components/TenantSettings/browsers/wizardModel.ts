/**
 * The state machine of the browser profile wizard (LOR-774), pure: what the address says, what each step needs before Next, how a site's
 * sign-in is judged from the profile's accounts, and what Cancel does. The wizard keeps nothing the address does not hold, so a reload, the
 * head's restart or a later tab resumes on the same step (`docs/design/DECISIONS.md`, 2026-10-30). Nothing in the address is a secret: the
 * friendly name, the purpose, the sites, which of them were signed in, and the profile once it exists.
 *
 * `?area=browsers&add=profile&step=sign-in&name=Work%20Google&site=google.com&site=github.com&profile=work-google&fresh=1&done=google.com`
 */
import type { BrowserProfile } from '../useBrowsers';
import { isValidName, slugify } from './cookieFile';

export const STEPS = ['sites', 'sign-in', 'check', 'done'] as const;
export type StepId = (typeof STEPS)[number];

/** The sites a person usually signs in to, each with the address its sign-in page lives at. The host is the one a detected account carries. */
export const USUAL_SITES: ReadonlyArray<{ host: string; label: string; signIn: string }> = [
  { host: 'google.com', label: 'Google', signIn: 'https://accounts.google.com/' },
  { host: 'github.com', label: 'GitHub', signIn: 'https://github.com/login' },
  { host: 'linear.app', label: 'Linear', signIn: 'https://linear.app/login' },
  { host: 'linkedin.com', label: 'LinkedIn', signIn: 'https://www.linkedin.com/login' },
  { host: 'x.com', label: 'X', signIn: 'https://x.com/i/flow/login' },
  { host: 'microsoft.com', label: 'Microsoft', signIn: 'https://login.microsoftonline.com/' },
];

export const MAX_SITES = 8;
const HOST =
  /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PROFILE = /^[a-z][a-z0-9-]{1,31}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_NAME = 60;
const MAX_PURPOSE = 200;

export type WizardState = {
  step: StepId;
  /** What the person typed: "Work Google". Empty once the profile exists and was not made here. */
  name: string;
  purpose: string;
  /** Who the browser is for (an administrator chooses; lowercase email); empty is the person who is making it. */
  owner: string;
  /** The sites to sign in to, hosts in the order they will be done. */
  sites: string[];
  /** The profile's name once it exists (made here, or an existing one the wizard was opened on). */
  profile: string | null;
  /** This wizard made the profile: only then does Cancel offer to remove it. */
  fresh: boolean;
  /** The sites whose sign-in the person finished (Done on the screen, or a cookie file imported). */
  done: string[];
};

/** A site as the person types it ("https://www.github.com/login", "Github.com") as a host; null when it is not one. */
export function siteHost(input: string): string | null {
  const text = input.trim().toLowerCase();
  if (text === '') {
    return null;
  }
  let host = text;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(text)) {
    try {
      const url = new URL(text);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return null;
      }
      host = url.hostname;
    } catch {
      return null;
    }
  } else {
    host = text.split(/[/?#]/)[0].replace(/:\d+$/, '');
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  return HOST.test(host) ? host : null;
}

/** The address the window opens on to sign in to `host`. */
export function signInAddress(host: string): string {
  return USUAL_SITES.find((site) => site.host === host)?.signIn ?? `https://${host}/`;
}

export const siteLabel = (host: string): string =>
  USUAL_SITES.find((site) => site.host === host)?.label ?? host;

const unique = (list: string[]) => [...new Set(list)];

/** The state the address describes, made safe: a value that is not what it should be is dropped, and a step the state cannot support falls back. */
export function readWizard(params: URLSearchParams): WizardState {
  const sites = unique(
    params
      .getAll('site')
      .map((value) => siteHost(value))
      .filter((value): value is string => value !== null),
  ).slice(0, MAX_SITES);
  const asked = params.get('profile') ?? '';
  const profile = PROFILE.test(asked) ? asked : null;
  const done = unique(params.getAll('done')).filter((host) => sites.includes(host));
  const step = (STEPS as readonly string[]).includes(params.get('step') ?? '')
    ? (params.get('step') as StepId)
    : 'sites';
  const state: WizardState = {
    step,
    name: (params.get('name') ?? '').slice(0, MAX_NAME),
    purpose: (params.get('purpose') ?? '').slice(0, MAX_PURPOSE),
    owner: EMAIL.test(params.get('owner') ?? '') ? (params.get('owner') ?? '').toLowerCase() : '',
    sites,
    profile,
    fresh: profile !== null && params.get('fresh') === '1',
    done,
  };
  return { ...state, step: reachable(state, step) };
}

/** The furthest the state can honestly be at: the later steps need the profile, and a profile with no site has nothing to sign in to. */
function reachable(state: WizardState, step: StepId): StepId {
  if (step === 'sites') {
    return 'sites';
  }
  if (state.profile === null) {
    return 'sites';
  }
  if (step === 'done') {
    return 'done';
  }
  return state.sites.length === 0 ? 'sites' : step;
}

/** The address, with the wizard's parameters set from `state` and everything else (the area) kept. */
export function writeWizard(current: URLSearchParams, state: WizardState): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const key of [
    'add',
    'step',
    'name',
    'purpose',
    'owner',
    'site',
    'profile',
    'fresh',
    'done',
  ]) {
    next.delete(key);
  }
  next.set('add', 'profile');
  next.set('step', state.step);
  if (state.name) next.set('name', state.name);
  if (state.purpose) next.set('purpose', state.purpose);
  if (state.owner) next.set('owner', state.owner);
  for (const site of state.sites) next.append('site', site);
  if (state.profile) next.set('profile', state.profile);
  if (state.profile && state.fresh) next.set('fresh', '1');
  for (const host of state.done) next.append('done', host);
  return next;
}

/** The address without the wizard at all: what Cancel and Finish go back to. */
export function leaveWizard(current: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(current);
  for (const key of [
    'add',
    'step',
    'name',
    'purpose',
    'owner',
    'site',
    'profile',
    'fresh',
    'done',
  ]) {
    next.delete(key);
  }
  return next;
}

/** What the name the person typed becomes, or null when it is not a name the service accepts. */
export const profileSlug = (name: string): string | null =>
  isValidName(name) ? slugify(name) : null;

/** Whether Next is possible on `step`. */
export function canAdvance(state: WizardState): boolean {
  switch (state.step) {
    case 'sites':
      return (state.profile !== null || profileSlug(state.name) !== null) && state.sites.length > 0;
    case 'sign-in':
      // Every site is either signed in or skipped on purpose: a person who has not finished one can still go on to check what the browser holds.
      return state.sites.length > 0;
    case 'check':
      return true;
    case 'done':
      return true;
  }
}

export const stepIndex = (step: StepId) => STEPS.indexOf(step);

/** The site the sign-in step is on: the first one not finished. */
export const nextSite = (state: WizardState): string | null =>
  state.sites.find((host) => !state.done.includes(host)) ?? null;

export const withSite = (state: WizardState, host: string): WizardState =>
  state.sites.includes(host) || state.sites.length >= MAX_SITES
    ? state
    : { ...state, sites: [...state.sites, host] };

export const withoutSite = (state: WizardState, host: string): WizardState => ({
  ...state,
  sites: state.sites.filter((site) => site !== host),
  done: state.done.filter((site) => site !== host),
});

export const withDone = (state: WizardState, host: string): WizardState =>
  state.sites.includes(host) && !state.done.includes(host)
    ? { ...state, done: [...state.done, host] }
    : state;

/** Whether an account's host is the site (the site itself, or one under the other: `app.example.com` and `example.com`). */
export function sameSite(site: string, accountHost: string): boolean {
  return (
    site === accountHost || site.endsWith(`.${accountHost}`) || accountHost.endsWith(`.${site}`)
  );
}

export type SiteCheck =
  /** The browser showed the sign-in and the account (`account`) where the product could read it. */
  | { kind: 'verified'; label: string }
  /** Cookies of a live session, and no account could be read. */
  | { kind: 'looks'; label: string }
  /** The person confirmed it by hand, with the account they typed or none. */
  | { kind: 'confirmed'; label: string }
  /** Nothing in the browser says it is signed in. */
  | { kind: 'none' };

/**
 * What the profile's accounts say of one site. Never "signed in" from cookies alone: a detected sign-in with no readable account is "looks signed
 * in" and is confirmed by the person (decided 2026-10-30). A hand confirmation counts only where the browser shows nothing better.
 */
export function checkSite(site: string, accounts: BrowserProfile['accounts']): SiteCheck {
  const mine = accounts.filter((account) => account.host !== null && sameSite(site, account.host));
  const read = mine.find((account) => account.source === 'detected' && !account.unknown);
  if (read && /\(.+\)$/.test(read.label)) {
    return { kind: 'verified', label: read.label };
  }
  const seen = mine.find((account) => account.source === 'detected');
  if (seen) {
    const confirmed = mine.find((account) => account.source === 'confirmed');
    return confirmed
      ? { kind: 'confirmed', label: confirmed.label }
      : { kind: 'looks', label: seen.label };
  }
  const confirmed = mine.find((account) => account.source === 'confirmed');
  return confirmed ? { kind: 'confirmed', label: confirmed.label } : { kind: 'none' };
}

/** The account text of a label "Google (name@example.com)", or null. */
export const accountOf = (label: string): string | null => /\(([^()]+)\)$/.exec(label)?.[1] ?? null;

/**
 * What Cancel does at this point. Nothing was created before the sign-in step, so it simply leaves; once this wizard made the profile it offers
 * to remove it (the service's own route, LOR-790), and a profile the wizard was only opened on is left as it was.
 */
export function cancelPlan(state: WizardState): { offerRemoval: boolean; profile: string | null } {
  return state.fresh && state.profile !== null && state.step !== 'done'
    ? { offerRemoval: true, profile: state.profile }
    : { offerRemoval: false, profile: null };
}

/** Whether every site was signed in and no hand confirmation is still owed: what the "done" line may say. */
export function summary(state: WizardState, accounts: BrowserProfile['accounts']) {
  const checks = state.sites.map((host) => ({ host, check: checkSite(host, accounts) }));
  return {
    signedIn: checks.filter((c) => c.check.kind !== 'none').map((c) => c.host),
    missing: checks.filter((c) => c.check.kind === 'none').map((c) => c.host),
  };
}
