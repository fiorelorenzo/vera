// The identity a run works GitHub with: a GitHub App of the owner's, whose private key only the code service reads. Each lease mints a token for
// one repository, with the permissions that lease needs and no other, which GitHub ends after an hour. The delivery credential that merges and
// releases is a different identity and never leaves the service, so the rulesets of the repository can stop this App where the run must not
// write (docs/develop/servers/code.md, "What a run is given").
import { sign } from "node:crypto";
import { GITHUB_URL, GitHubError } from "./github.mjs";

const TIMEOUT_MS = 15_000;
/** GitHub takes an App's own token for ten minutes at most; a clock a little ahead of GitHub's is allowed for. */
const APP_TOKEN_S = 540;
const CLOCK_SKEW_S = 60;

/** All a chat's reading of code is ever given, whatever the App itself holds. */
export const READ_PERMISSIONS = Object.freeze(["contents", "metadata", "issues", "pull_requests"]);

const base64url = (value) => Buffer.from(value).toString("base64url");

/** A ruleset's ref pattern, `*` and `?` staying within one level and `**` crossing them. */
const globOf = (pattern) => new RegExp(`^${pattern.split(/(\*\*|\*|\?)/).map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("")}$`);

/**
 * @param {object} args
 * @param {string | number} args.appId
 * @param {() => string} args.privateKey - the App's key in PEM, read on every mint.
 */
export function createGitHubApp({ appId, privateKey, fetch: send = fetch, url = GITHUB_URL, now = Date.now }) {
  /** The App's own token, which only asks for installation tokens. */
  const appToken = () => {
    const at = Math.floor(now() / 1000);
    const body = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat: at - CLOCK_SKEW_S, exp: at + APP_TOKEN_S, iss: String(appId) }))}`;
    return `${body}.${base64url(sign("RSA-SHA256", Buffer.from(body), privateKey()))}`;
  };

  async function call(method, path, bearer, body) {
    const res = await send(`${url}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${bearer}`, "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new GitHubError(res.status, `GitHub answered ${res.status}: ${data.message ?? "no reason"}`);
    return data;
  }

  /** A token of one repository with exactly `permissions`, whatever else the App was granted. */
  async function token(repo, permissions) {
    const bearer = appToken();
    const installation = await call("GET", `/repos/${repo}/installation`, bearer);
    const made = await call("POST", `/app/installations/${installation.id}/access_tokens`, bearer, { repositories: [repo.split("/")[1]], permissions });
    return made.token;
  }

  return {
    /** The App's installation that covers `repo`, or null where it is not installed there or is suspended. */
    async installationOf(repo) {
      try {
        const installation = await call("GET", `/repos/${repo}/installation`, appToken());
        return installation.suspended_at ? null : installation;
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },

    /**
     * A token that only reads the repositories `repositoryIds` of an installation: every permission it asks is `read`, and only those
     * of `READ_PERMISSIONS` the installation holds. GitHub refuses (422) a repository the installation does not cover.
     */
    async readAccess(installation, repositoryIds) {
      const permissions = Object.fromEntries(READ_PERMISSIONS.filter((name) => name === "metadata" || installation.permissions?.[name]).map((name) => [name, "read"]));
      const made = await call("POST", `/app/installations/${installation.id}/access_tokens`, appToken(), { repository_ids: repositoryIds, permissions });
      return { token: made.token, expiresAt: made.expires_at };
    },

    /** What a run pushes its branch and opens its pull request with: no actions, no workflows. */
    pushToken: (repo) => token(repo, { contents: "write", pull_requests: "write" }),
    readToken: (repo) => token(repo, { contents: "read" }),
    /** What the service reads and writes a repository's issues with (`github-issues.mjs`). */
    issueToken: (repo) => token(repo, { issues: "write", metadata: "read" }),
    /** The App's own id and slug: its posts are told apart by them. */
    async itself() {
      const { id, slug } = await call("GET", "/app", appToken());
      return { id, slug };
    },

    /**
     * Whether a ruleset keeps the App from writing `branch`: one that restricts updates. A required approval does not: the App can give one to a
     * pull request somebody else opened. Whether the App was made a bypass actor of the ruleset cannot be seen from here.
     */
    async protects(repo, branch) {
      const bearer = await token(repo, { metadata: "read" });
      const rules = await call("GET", `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`, bearer);
      return rules.some((rule) => rule.type === "update");
    },

    /** Whether an active tag ruleset restricts both the creation and the update of the tag `name`. */
    async protectsTag(repo, name) {
      const bearer = await token(repo, { metadata: "read" });
      const ref = `refs/tags/${name}`;
      const covers = (patterns = []) => patterns.some((pattern) => pattern === "~ALL" || globOf(pattern).test(ref));
      const restricted = new Set();
      for (const { id, target, enforcement } of await call("GET", `/repos/${repo}/rulesets?targets=tag&per_page=100`, bearer)) {
        if (target !== "tag" || enforcement !== "active") continue;
        const { conditions, rules = [] } = await call("GET", `/repos/${repo}/rulesets/${id}`, bearer);
        if (!covers(conditions?.ref_name?.include) || covers(conditions?.ref_name?.exclude)) continue;
        for (const rule of rules) restricted.add(rule.type);
      }
      return restricted.has("creation") && restricted.has("update");
    },
  };
}
