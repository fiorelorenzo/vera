/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What the live browser service says about the agent's Chrome profiles, as the page reads it: the shape of one
 * `state` event of `GET /api/tenant/browser/stream`, a defensive parser for it, and the few rules the panel, the
 * header button and the chat line share (what a badge says, which tab is selected, how old a picture is).
 *
 * Nothing here names a profile: how many there are, what they are called and in which order comes from the payload.
 * The payload is data from a host process, so it is re-read field by field and clipped, never trusted for its shape.
 */

import { isRecord } from '../Messages/Content/ToolResultCards/safe';

export type LiveWithheld =
  | 'password'
  | 'challenge'
  | 'handoff'
  | 'unreadable'
  | 'private'
  | 'sensitive';

/** The fixed title the service sends for a tab or a step it withholds; the panel draws its own words for it. */
export const HIDDEN_TITLE = 'Hidden page';

export interface LiveHistory {
  /** Index into `entries` of the page the tab is on; entries after it are "forward" steps. */
  current: number;
  entries: Array<{ title: string; url: string }>;
}

export interface LiveTab {
  /** The CDP target id: 32 upper-case hex characters. */
  id: string;
  title: string;
  /** Origin and path only: the service strips the query and the fragment. */
  url: string;
  front: boolean;
  /**
   * `at`: when the tab's picture was last seen to be current, epoch milliseconds of the service's clock (it moves on every
   * capture, also of a page that did not change). `rev`: which picture it is: only a change in `rev` is a new image.
   */
  picture: { at: number; rev: number } | null;
  withheld: LiveWithheld | null;
  history: LiveHistory | null;
}

export interface LiveProfile {
  /** The MCP mount name: the key a chat message's browser session carries as `server`. */
  name: string;
  label: { it?: string; en?: string };
  running: boolean;
  /** A person holds the profile now. */
  handoff: boolean;
  /** Who holds it: `person` = this panel's own "take control" (so it may end it), `other` = the assistant or a worker; `null` when nobody does. */
  handoffBy: 'person' | 'other' | null;
  /** `false`: the tenant switched this profile's pictures off. Tabs and history are still shown. */
  pictures: boolean;
  /** The name to send to take control; `null` = cannot be offered. */
  handoffProfile: string | null;
  tabs: LiveTab[];
}

export interface LiveState {
  at: number;
  profiles: LiveProfile[];
}

const PROFILE_NAME = /^[a-z0-9-]{1,40}$/;
const HANDOFF_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TAB_ID = /^[A-F0-9]{32}$/;
const WITHHELD: Record<string, LiveWithheld> = {
  password: 'password',
  challenge: 'challenge',
  handoff: 'handoff',
  unreadable: 'unreadable',
  private: 'private',
  sensitive: 'sensitive',
};
const MAX_PROFILES = 24;
const MAX_TABS = 100;
const MAX_ENTRIES = 200;
const MAX_TITLE = 200;
const MAX_URL = 2048;
const MAX_LABEL = 60;

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

function parseHistory(raw: unknown): LiveHistory | null {
  if (!isRecord(raw) || !Array.isArray(raw.entries) || raw.entries.length === 0) {
    return null;
  }
  const entries = raw.entries.slice(0, MAX_ENTRIES).map((entry) => ({
    title: isRecord(entry) ? text(entry.title, MAX_TITLE) : '',
    url: isRecord(entry) ? text(entry.url, MAX_URL) : '',
  }));
  const current =
    typeof raw.current === 'number' && Number.isInteger(raw.current) ? raw.current : 0;
  return { current: Math.min(Math.max(current, 0), entries.length - 1), entries };
}

function parseTab(raw: unknown): LiveTab | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !TAB_ID.test(raw.id)) {
    return null;
  }
  const picture = isRecord(raw.picture) ? raw.picture : null;
  const at = picture != null && typeof picture.at === 'number' ? picture.at : null;
  let withheld: LiveWithheld | null = null;
  if (typeof raw.withheld === 'string') {
    withheld = WITHHELD[raw.withheld] ?? 'unreadable';
  }
  return {
    id: raw.id,
    title: text(raw.title, MAX_TITLE),
    url: text(raw.url, MAX_URL),
    front: raw.front === true,
    picture:
      at != null && Number.isFinite(at)
        ? { at, rev: picture != null && Number.isFinite(picture.rev) ? Number(picture.rev) : at }
        : null,
    withheld,
    history: parseHistory(raw.history),
  };
}

function handoffBy(raw: Record<string, unknown>): 'person' | 'other' | null {
  if (raw.handoff !== true) {
    return null;
  }
  return raw.handoffBy === 'person' ? 'person' : 'other';
}

function parseProfile(raw: unknown): LiveProfile | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || !PROFILE_NAME.test(raw.name)) {
    return null;
  }
  const label = isRecord(raw.label) ? raw.label : {};
  const running = raw.running === true;
  const tabs = running && Array.isArray(raw.tabs) ? raw.tabs : [];
  return {
    name: raw.name,
    label: {
      ...(typeof label.it === 'string' ? { it: label.it.slice(0, MAX_LABEL) } : {}),
      ...(typeof label.en === 'string' ? { en: label.en.slice(0, MAX_LABEL) } : {}),
    },
    running,
    handoff: raw.handoff === true,
    handoffBy: handoffBy(raw),
    pictures: raw.pictures !== false,
    handoffProfile:
      typeof raw.handoffProfile === 'string' && HANDOFF_NAME.test(raw.handoffProfile)
        ? raw.handoffProfile
        : null,
    tabs: tabs
      .slice(0, MAX_TABS)
      .map(parseTab)
      .filter((tab): tab is LiveTab => tab != null),
  };
}

/** One profile of the activity feed (LOR-983): the light read, with no tab, title, address or picture. */
export interface ActivityFeedProfile {
  name: string;
  label: { it?: string; en?: string };
  running: boolean;
  /** A person holds the profile now (see {@link LiveProfile.handoff}). */
  handoff: boolean;
  handoffBy: 'person' | 'other' | null;
  /** The service's clock: when the profile's tabs last moved, `null` before anything moved. */
  changedAt: number | null;
}

/** One `activity` event's data. */
export interface ActivityFeedState {
  at: number;
  profiles: ActivityFeedProfile[];
}

/** One `activity` event's data, or `null` when it is not one. */
export function parseActivityFeed(raw: unknown): ActivityFeedState | null {
  if (!isRecord(raw) || !Array.isArray(raw.profiles)) {
    return null;
  }
  const profiles = raw.profiles.slice(0, MAX_PROFILES).flatMap((entry): ActivityFeedProfile[] => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !PROFILE_NAME.test(entry.name)) {
      return [];
    }
    const label = isRecord(entry.label) ? entry.label : {};
    const changedAt =
      typeof entry.changedAt === 'number' && Number.isFinite(entry.changedAt)
        ? entry.changedAt
        : null;
    return [
      {
        name: entry.name,
        label: {
          ...(typeof label.it === 'string' ? { it: label.it.slice(0, MAX_LABEL) } : {}),
          ...(typeof label.en === 'string' ? { en: label.en.slice(0, MAX_LABEL) } : {}),
        },
        running: entry.running === true,
        handoff: entry.handoff === true,
        handoffBy: handoffBy(entry),
        changedAt,
      },
    ];
  });
  return {
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : Date.now(),
    profiles,
  };
}

/** One `state` event's data, or `null` when it is not a state at all. */
export function parseLiveState(raw: unknown): LiveState | null {
  if (!isRecord(raw) || !Array.isArray(raw.profiles)) {
    return null;
  }
  return {
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : Date.now(),
    profiles: raw.profiles
      .slice(0, MAX_PROFILES)
      .map(parseProfile)
      .filter((profile): profile is LiveProfile => profile != null),
  };
}

/** The profile's name in the reader's language: its own label, else the other language's, else the mount name. */
export function profileLabel(profile: Pick<LiveProfile, 'name' | 'label'>, lang: string): string {
  const base = lang.toLowerCase().split('-')[0] as 'it' | 'en';
  return profile.label[base] ?? profile.label.en ?? profile.label.it ?? profile.name;
}

/**
 * The short name of a profile when only the mount's title is known (the stream is closed): the same rule the live service
 * applies to make a label, so a profile has one name whether or not the panel is open. "Chrome personale" -> "Personale",
 * "Vortex Chrome" -> "Vortex"; a title that is only "Chrome" stays as it is.
 */
export function shortProfileName(title: string): string {
  const words = title.split(/\s+/).filter((word) => word !== '' && word.toLowerCase() !== 'chrome');
  const short = words.join(' ');
  return short === '' ? title : short.charAt(0).toUpperCase() + short.slice(1);
}

/** A tab with nothing in it: no address, `about:blank` or Chrome's new-tab page. It is a blank tab, not a private one. */
export function isBlankTab(tab: Pick<LiveTab, 'url' | 'withheld'>): boolean {
  return tab.withheld == null && /^(about:blank|chrome:\/\/newtab)\/?$|^$/i.test(tab.url.trim());
}

/** What the header button counts: the profiles that run, and every tab those have open. */
export function liveSummary(state: LiveState | null): { running: number; tabs: number } {
  let running = 0;
  let tabs = 0;
  for (const profile of state?.profiles ?? []) {
    if (profile.running) {
      running += 1;
      tabs += profile.tabs.length;
    }
  }
  return { running, tabs };
}

export type LiveBadge = { kind: 'withheld'; reason: LiveWithheld } | { kind: 'front' | 'idle' };

/** The badge rule: a withheld picture says why, else the front tab (whoever is driving it: Vera, a worker or the person), else a tab that stands still. */
export function badgeOf(tab: Pick<LiveTab, 'withheld' | 'front'>): LiveBadge {
  if (tab.withheld != null) {
    return { kind: 'withheld', reason: tab.withheld };
  }
  return { kind: tab.front ? 'front' : 'idle' };
}

/** Origin and path of an address (`https://host/path`), the part two addresses of one page share; `''` when it is none. */
export function originPath(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** The host of an address, lower-cased, or `''`. */
export function hostOfUrl(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** What a request to show the browser names: a profile and, if it can, the tab (by id, else by the site it was on). */
export interface LiveSelection {
  profile: string;
  tabId?: string;
  host?: string;
}

/** The front tab of a profile, else its first. */
export function frontTab(profile: LiveProfile | undefined): LiveTab | undefined {
  return profile?.tabs.find((tab) => tab.front) ?? profile?.tabs[0];
}

/**
 * The profile and tab the panel shows: the requested profile (while it is still reported), and in it the requested tab by
 * id, else by site (the front one among several), else the front one; with no usable request, the first running profile.
 */
export function resolveSelection(
  state: LiveState | null,
  selection: LiveSelection | null,
): { profile: LiveProfile; tab: LiveTab | undefined } | null {
  const profiles = state?.profiles ?? [];
  const profile =
    profiles.find((candidate) => candidate.name === selection?.profile) ??
    profiles.find((candidate) => candidate.running) ??
    profiles[0];
  if (profile == null) {
    return null;
  }
  const wantedHost = selection?.host?.toLowerCase();
  const tab =
    (selection?.tabId != null
      ? profile.tabs.find((candidate) => candidate.id === selection.tabId)
      : undefined) ??
    (wantedHost != null && wantedHost !== ''
      ? (profile.tabs.find(
          (candidate) => candidate.front && hostOfUrl(candidate.url) === wantedHost,
        ) ?? profile.tabs.find((candidate) => hostOfUrl(candidate.url) === wantedHost))
      : undefined) ??
    frontTab(profile);
  return { profile, tab };
}

/** How old a picture is, in whole seconds: the service's own gap between its state and the capture, plus the time since the state arrived here, so a skewed clock never shows. */
export function pictureAgeSeconds(
  state: LiveState,
  receivedAt: number,
  pictureAt: number,
  now: number,
): number {
  return Math.max(0, Math.round((state.at - pictureAt + (now - receivedAt)) / 1000));
}
