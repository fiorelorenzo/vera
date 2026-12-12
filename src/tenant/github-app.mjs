// LOR-813: what an installation's GitHub App is, as pure functions: where its host's API and pages are, the manifest an administrator posts to GitHub to create it,
// and the signed token the app proves itself to GitHub with. Nothing here reads a file, calls GitHub or holds a secret; `src/services/settings/github.mjs` does that.
//
// One app per installation, public (an organisation can install a public app; a private one is installable only by its owner's account). It asks for the least a
// coding agent needs: contents (write), pull requests (write) and metadata (read, which GitHub grants to every app). It has no webhook: the installations are read from
// GitHub when the area is opened, and a run asks for its own token when it starts.
import { createSign } from "node:crypto";
import { GITHUB_HOST } from "./repo-url.mjs";

/** What the app is created with: the permissions it can ever be given, and so the most any installation token of it can do. */
export const APP_PERMISSIONS = Object.freeze({ contents: "write", pull_requests: "write", metadata: "read" });
/** What the write token of a run carries (the app's metadata read is implied by any token): push a branch and open a pull request. Only the dispatch service holds it (`access: "write"` of `run-token`): the agent's own git reaches GitHub through the run's channel, which checks every ref. */
export const RUN_PERMISSIONS = Object.freeze({ contents: "write", pull_requests: "write" });
/** What the token an agent can hold carries (`access: "read"`, the default of `run-token`): read the repository and its pull requests, change nothing, so a token an agent prints or sends anywhere can push no ref and merge nothing (LOR-1162). */
export const RUN_READ_PERMISSIONS = Object.freeze({ contents: "read", pull_requests: "read" });
/** What the clone and the fetch of the installation's own repository folder carry. */
export const CLONE_PERMISSIONS = Object.freeze({ contents: "read" });
/** What the skills service gets on the tenant's skills repository: it pushes the learned skills there and pulls them back. */
export const SKILLS_PERMISSIONS = Object.freeze({ contents: "write" });

/** The address of a host's REST API: GitHub's own, or a GitHub Enterprise server's `/api/v3`. Never a name a caller supplied: it is `github.com` or the operator's `dispatch.repoHost`. */
export const apiBaseOf = (host) => (host === GITHUB_HOST ? "https://api.github.com" : `https://${host}/api/v3`);

/** The address of a host's web pages (the app's page, the sign-in page, where an app is created). */
export const webOrigin = (host) => `https://${host}`;

/** The address an organisation owner or a person installs the app from. */
export const installUrlOf = (host, slug) => `${webOrigin(host)}/apps/${slug}/installations/new`;

/** The address of the app's own page. */
export const appUrlOf = (host, slug) => `${webOrigin(host)}/apps/${slug}`;

const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** GitHub's own limit on an app's name is 34 characters. */
export const MAX_APP_NAME = 34;
const APP_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,33}$/u;

/** The organisation name an administrator may type, or null when it is not one GitHub allows. */
export const orgOf = (text) => (typeof text === "string" && ORG.test(text.trim()) ? text.trim() : null);
/** The app name an administrator may type, or null when it is not one GitHub allows (at most 34 characters, letters and digits and a few marks). */
export const appNameOf = (text) => (typeof text === "string" && APP_NAME.test(text.trim()) ? text.trim() : null);

/**
 * The manifest posted to GitHub (`POST <web origin>/settings/apps/new?state=...`, or `/organizations/<org>/settings/apps/new`), as a form field, to create the app.
 * The three addresses are on the installation's own public domain: GitHub sends the browser back to `redirect_url` with a code once the app is made, to
 * `callback_urls` after a person authorises it, and to `setup_url` after an install.
 *
 * @param {{ name: string, domain: string, description?: string }} input `domain` is the installation's public domain (`tenant.domain`)
 */
export function manifestFor({ name, domain, description }) {
  const origin = `https://${domain}`;
  return {
    name,
    url: origin,
    description: description ?? "Lets the coding agents of this installation push a branch and open a pull request for the person who asked.",
    redirect_url: `${origin}/api/tenant/github/app/callback`,
    callback_urls: [`${origin}/api/tenant/github/user/callback`],
    setup_url: `${origin}/api/tenant/github/installed`,
    setup_on_update: true,
    public: true,
    request_oauth_on_install: false,
    default_permissions: { ...APP_PERMISSIONS },
    default_events: [],
  };
}

const b64u = (value) => Buffer.from(value).toString("base64url");

/**
 * The signed token an app proves itself to GitHub with (`Authorization: Bearer <jwt>` on the app's own routes: its installations, an installation token, the
 * installation of a repository). RS256, issued a minute in the past for clock drift and good for nine minutes (GitHub's ceiling is ten). `issuer` is the app's
 * client id, which GitHub accepts in place of its numeric id.
 *
 * @param {{ issuer: string, privateKey: string, now?: number }} input `now` in milliseconds
 */
export function appJwt({ issuer, privateKey, now = Date.now() }) {
  const issued = Math.floor(now / 1000);
  const body = `${b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64u(JSON.stringify({ iat: issued - 60, exp: issued + 540, iss: issuer }))}`;
  const signature = createSign("RSA-SHA256").update(body).sign(privateKey);
  return `${body}.${b64u(signature)}`;
}

/** The part of a GitHub address that names a repository: `owner/name`, or null when it is not one. */
export function splitRepo(text) {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99})$/.exec(String(text ?? ""));
  return m && m[2] !== "." && m[2] !== ".." ? { owner: m[1], name: m[2], full: `${m[1]}/${m[2]}` } : null;
}
