// The browser profiles of an installation, as their callers see them (`src/services/browser-broker/profile-broker.mjs`: `list`/`up`; `src/services/escalation/handoff.mjs`: `handoff`/`handoffEnd`;
// `src/services/settings/browsers.mjs`: `create`, `importCookies`, `remove`, `readSession`, `closePages`): the shapes of their arguments and results, the errors they reject with and the
// name a profile may have. `index.mjs` implements them over containers; `for-tenant.mjs` answers `NotEnabled` for an installation that has no browser.

/**
 * @typedef {Object} ProfileInfo
 * @property {string} name
 * @property {boolean} up - whether this profile currently answers to a live browser session.
 * @property {string} cdpUrl - where a session on this profile can be reached over the Chrome
 *   DevTools Protocol, whether or not `up` is true right now (LOR-395: a caller that starts a
 *   profile from `up` needs this to hand the browser tool its `app.cdp_url`).
 * @property {number} [slot] - the number the profile's ports derive from, when it has one.
 * @property {string} [purpose] - what the profile is for, in the words of whoever made it.
 * @property {string[]} [services] - the positive list of sign-ins somebody verified on this
 *   profile (`google:user@example.com`, `github`), verbatim. A list somebody keeps, not a proof.
 * @property {boolean} [pinned] - a human is in the profile right now (a login or a handoff), so an agent
 *   or an import keeps off.
 *
 * @typedef {Object} ListProfilesResult
 * @property {ProfileInfo[]} profiles
 */

/**
 * @typedef {Object} UpArgs
 * @property {string} name
 *
 * @typedef {Object} UpResult
 * @property {string} name
 * @property {string} cdpUrl - where the now-running session can be reached over CDP.
 */

/**
 * @typedef {Object} HandoffArgs
 * @property {string} profile - MUST be a name `list` already reported; never invented.
 * @property {string} reason - one line: what it is for and what the human is expected to do.
 * @property {string} [url] - the http(s) page the human should land on; omitted, the window
 *   shows whatever it last did, `about:blank` on a freshly started profile.
 *
 * @typedef {Object} HandoffResult
 * @property {string} url - the link the human opens to take the screen.
 */

/**
 * @typedef {Object} HandoffEndArgs
 * @property {string} profile
 */

/**
 * @typedef {Object} CreateArgs
 * @property {string} name - lowercase letters, digits and dashes, 2 to 32 characters, starting with a letter.
 * @property {string} [purpose] - one line on what the profile is for.
 *
 * @typedef {Object} CreateResult
 * @property {string} name
 * @property {string} cdpUrl - where the profile will answer once it is started; `create` never starts it.
 */

/**
 * A cookie as `importCookies` takes it: already validated and normalised by the caller.
 *
 * @typedef {Object} ImportCookie
 * @property {string} name
 * @property {string} value
 * @property {string} domain - a leading dot means "and its subdomains".
 * @property {string} path
 * @property {boolean} secure
 * @property {boolean} httpOnly
 * @property {"Strict"|"Lax"|"None"} [sameSite]
 * @property {number} [expires] - epoch seconds; omitted for a session cookie.
 *
 * @typedef {Object} ImportCookiesArgs
 * @property {string} name - a profile `list` reported.
 * @property {ImportCookie[]} cookies
 *
 * @typedef {Object} ImportCookiesResult
 * @property {number} total - how many cookies were handed to the browser.
 * @property {number} landed - how many the browser's own store held afterwards (it drops what it dislikes silently).
 * @property {string[]} rejectedDomains - the domains of the ones that did not land.
 * @property {Array<{ domain: string, count: number }>} domains - the cookies that landed, per domain.
 * @property {import("./cookie-meta.mjs").SessionCookie[]} [cookies] - the whole store as the browser held it afterwards: names, domains and expiry, never a value (LOR-775).
 */

/**
 * @typedef {import("./session-read.mjs").SessionRead} SessionRead
 */

/**
 * @typedef {Object} RemoveArgs
 * @property {string} name - a profile `list` reported.
 *
 * @typedef {Object} RemoveResult
 * @property {string} name
 * @property {boolean} removed - false when it no longer existed.
 */

/**
 * @typedef {Object} ClosePagesArgs
 * @property {string} name - a profile `list` reported.
 * @property {string} state - the OAuth `state` of one Google sign-in (LOR-1134): the tabs whose address carries it, raw or percent-encoded (the sign-in's redirect page and the Google
 *   pages that nest it in their own address), are closed; every other tab stays.
 *
 * @typedef {import("./page-close.mjs").ClosePagesResult} ClosePagesResult
 */

/** A human is in the profile (a login or a handoff), so nothing may be written into it. */
export class ProfileBusyError extends Error {
  constructor(message = "a person is using this profile right now") {
    super(message);
    this.name = "ProfileBusyError";
    this.code = "profile_busy";
  }
}

/** `create` was asked for a name that already exists. */
export class ProfileExistsError extends Error {
  constructor(message = "a profile with that name already exists") {
    super(message);
    this.name = "ProfileExistsError";
    this.code = "profile_exists";
  }
}

/** `create` was asked for a name that is not a valid profile name. */
export class ProfileNameError extends Error {
  constructor(message = "a profile name is lowercase letters, digits and dashes, starts with a letter and is 2 to 32 characters") {
    super(message);
    this.name = "ProfileNameError";
    this.code = "bad_name";
  }
}

/** `remove` was asked for a profile that is not Settings' to delete: one the tenant file names (the operator's). */
export class ProfileNotRemovableError extends Error {
  constructor(message = "this profile belongs to the installation's configuration and is not removed from here") {
    super(message);
    this.name = "ProfileNotRemovableError";
    this.code = "not_removable";
  }
}

/** What a profile may be called. */
export const PROFILE_NAME = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * @typedef {Object} BrowserProfiles
 * @property {() => Promise<ListProfilesResult | import("../shared/not-enabled.mjs").NotEnabled>} list
 * @property {(args: UpArgs) => Promise<UpResult | import("../shared/not-enabled.mjs").NotEnabled>} up
 * @property {(args: HandoffArgs) => Promise<HandoffResult | import("../shared/not-enabled.mjs").NotEnabled>} handoff
 * @property {(args: HandoffEndArgs) => Promise<void | import("../shared/not-enabled.mjs").NotEnabled>} handoffEnd
 * @property {(args: CreateArgs) => Promise<CreateResult | import("../shared/not-enabled.mjs").NotEnabled>} create - makes an empty profile;
 *   rejects with {@link ProfileNameError} or {@link ProfileExistsError}. Never starts it.
 * @property {(args: RemoveArgs) => Promise<RemoveResult | import("../shared/not-enabled.mjs").NotEnabled>} remove - deletes a profile Settings made
 *   (its browser, if running, and all its data); rejects with {@link ProfileBusyError} while a person is in it, {@link ProfileNotRemovableError}
 *   for a profile the tenant file names, and {@link ProfileNameError} for a name that is not one. A name that does not exist is a no-op answer
 *   with `removed: false`.
 * @property {(args: ImportCookiesArgs) => Promise<ImportCookiesResult | import("../shared/not-enabled.mjs").NotEnabled>} importCookies -
 *   puts cookies into a profile's store and reports what the store held afterwards; rejects with
 *   {@link ProfileBusyError} while a person is in the profile.
 * @property {(args: { name: string }) => Promise<SessionRead | import("../shared/not-enabled.mjs").NotEnabled>} readSession - what a running profile
 *   shows of its sign-ins (LOR-775): its cookies as names, domains and expiry (never a value) and its open tabs' addresses and titles.
 *   Read-only; never starts a profile (`{ up: false }` for one that is not running) and never waits for a person to leave it.
 * @property {(args: ClosePagesArgs) => Promise<ClosePagesResult | import("../shared/not-enabled.mjs").NotEnabled>} closePages - closes in a running profile the tabs of one Google sign-in
 *   (LOR-1134). Never starts a profile (`{ up: false, closed: 0 }` for one that is not running); a tab that will not close is not counted; rejects when the browser cannot be reached.
 */

export const BROWSER_PROFILES_METHODS = ["list", "up", "handoff", "handoffEnd", "create", "importCookies", "remove", "readSession", "closePages"];
