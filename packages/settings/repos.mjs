// LOR-794: the repositories the coding agents work on, as the Settings area sees them: the list, adding one by its address and removing it.
//
// Nothing here clones. Adding or removing is a change to `dispatch.repos` in the tenant file, made through the same path as every other
// change (`settings.change`: the schema and the policy rules, the capabilities, the history with an undo, the audit trail and the apply plan), and the
// dispatch service, which owns the installation's repository folder, reads the list and does the difference (`packages/dispatch-mcp/repo-sync.mjs`). What this adds
// is the shape of the request (an address, not operations), the one refusal a form needs in words, and how each repository stands, asked of the dispatch service.
//
//   capabilities   `settings.write` to add or remove a shared repository, `settings.read` to see the list. LOR-940: a person with `repositories.add` (`dispatch.use` holds it) adds
//                  repositories of their own, which only they and the people who add the same one are offered (`owners`, `personal.mjs`, `canUseRepo`); the one who adds is the one who removes
//                  (the entry goes with its last owner), and nobody else, an administrator included, removes it, changes it or is shown more of it than its name and owners.
//   no key         since LOR-813 a repository has no key of its own: the installation's GitHub App is what reads it and what a run pushes with (`github.mjs`). The list says,
//                  per repository, whether the app is installed on it and what the person asking could do on it.
//   who is offered a repository (LOR-781): every role, or the roles chosen when it is added or later (`dispatch.repos[].roles`).
import { request as httpRequest } from "node:http";
import { clientsDir as installClientsDir } from "@assistant/core/install.mjs";
import { signIdentity } from "@assistant/core/identity.mjs";
import { allowedRepoHosts, parseRepoUrl } from "@assistant/core/repo-url.mjs";
import { dispatchPort, dispatchTokenFile } from "../dispatch-mcp/channel.mjs";
import { readFileSync } from "node:fs";
import { CAPABILITY } from "./fields.mjs";
import { ChangeError } from "./changes.mjs";
import { isPersonalRepo, repoOwners } from "./personal.mjs";
import { canUseRepo, normalizeEmail } from "@assistant/core/capabilities.mjs";

const STATUS_TIMEOUT_MS = 4000;
/** How many repositories one add may carry. */
const MAX_ADD = 20;

/**
 * May this person add a repository: on an installation with coding agents, one of their own (`repositories.add`) or one shared with roles (`settings.write`).
 * The list's `canAdd` and the Connections page's `may.repositories` (whether it offers the Repositories tab at all) are this one rule.
 */
export const mayAddRepos = (tenant, email, can) =>
  tenant !== null && tenant.features.dispatch && (can(tenant, email, CAPABILITY.write) || can(tenant, email, CAPABILITY.addRepo));

/**
 * How each repository stands, asked of the dispatch service (`GET /repos`, the bearer the head's own calls use and the signed identity of the
 * person asking). Null when it cannot be asked (not running yet, not reachable): the area then says "not known", never an error.
 *
 * @param {{ tenant: object, caller: { email: string, userId?: string }, env?: NodeJS.ProcessEnv, identityKey: () => string | null, request?: typeof httpRequest }} options
 */
export function askDispatch({ tenant, caller, env = process.env, identityKey, request = httpRequest }) {
  return new Promise((resolve) => {
    let bearer;
    let key;
    try {
      bearer = readFileSync(dispatchTokenFile(tenant, installClientsDir(env)), "utf8").trim();
      key = identityKey();
    } catch {
      return resolve(null);
    }
    if (!bearer || !key) return resolve(null);
    const identity = signIdentity({ uid: caller.userId ?? "settings", email: caller.email, aud: "dispatch" }, key);
    const req = request({ host: "127.0.0.1", port: dispatchPort(tenant.dispatch), path: "/repos", method: "GET", headers: { authorization: `Bearer ${bearer}`, "x-assistant-identity": identity }, timeout: STATUS_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

/**
 * @param {{
 *   current: () => Promise<{ text: string, tenant: object | null, config: object }>,
 *   need: (caller: object, tenant: object | null, capability: string, action: string) => void,
 *   change: (caller: object, request: object) => Promise<object>,
 *   head: () => Promise<string>,
 *   can: (tenant: object | null, email: string | null, capability: string) => boolean,
 *   dispatchStatus: (tenant: object, caller: object) => Promise<{ enabled?: boolean, repos?: object[] } | null>,
 * }} deps
 */
export function createRepos({ current, need, change, head, can, dispatchStatus, githubView = async () => ({ githubApp: false, rows: new Map() }) }) {
  const hostOf = (tenant) => tenant.dispatch.repoHost;

  /** The roles a repository may be offered to: the built-in member role and each declared role that is not the administrators' (they are offered everything). */
  const choosable = (tenant) => ["member", ...tenant.roles.filter((role) => !role.admin).map((role) => role.name)];

  /**
   * The roles to write for a choice: null (everyone) when none or all of the choosable ones are named, else the names in the order they are listed.
   * @returns {string[] | null}
   */
  function rolesOf(tenant, given) {
    if (given === undefined || given === null) return null;
    const invalid = (message) => new ChangeError(message, { code: "invalid", status: 422, problems: [{ path: "roles", message }] });
    if (!Array.isArray(given) || given.some((name) => typeof name !== "string")) throw invalid("the roles are a list of names");
    const all = choosable(tenant);
    const unknown = given.find((name) => !all.includes(name));
    if (unknown !== undefined) throw invalid(`"${String(unknown).slice(0, 60)}" is not a role of this installation`);
    const chosen = all.filter((name) => given.includes(name));
    return chosen.length === 0 || chosen.length === all.length ? null : chosen;
  }

  /** The index and entry of the repository `name` (its folder), or `{ index: -1 }`. */
  const find = (tenant, name) => {
    const index = tenant.dispatch.repos.findIndex((entry) => {
      const parsed = parseRepoUrl(entry.url, { host: hostOf(tenant) });
      return parsed.ok && parsed.name === name;
    });
    return { index, entry: index === -1 ? undefined : tenant.dispatch.repos[index] };
  };
  const owns = (entry, caller) => repoOwners(entry).includes(normalizeEmail(caller.email));

  async function list(caller) {
    const cur = await current();
    const tenant = cur.tenant;
    // Who reads the whole list (an administrator, whose personal ones are only named) and who reads their own (a person who may add repositories, LOR-940).
    const reads = tenant !== null && can(tenant, caller.email, CAPABILITY.read);
    if (!reads && !(tenant !== null && can(tenant, caller.email, CAPABILITY.addRepo))) need(caller, tenant, CAPABILITY.read, "read");
    const revision = await head();
    if (!tenant.features.dispatch) return { enabled: false, reason: "This installation has no coding agents, so there are no repositories to keep.", repos: [], revision };
    const status = await dispatchStatus(tenant, caller);
    const byName = new Map((status?.repos ?? []).map((row) => [row.name, row]));
    const listed = tenant.dispatch.repos.map((entry) => ({ entry, parsed: parseRepoUrl(entry.url, { host: hostOf(tenant) }) })).filter(({ parsed }) => parsed.ok);
    // Whether the app is installed on each, and what THE CALLER could do on it (their own GitHub, asked a minute ago at most); not known when GitHub cannot be asked. Only for what they are shown.
    const shown = listed.filter(({ entry, parsed }) => (isPersonalRepo(entry) ? owns(entry, caller) : reads || canUseRepo(tenant, caller.email, parsed.name)));
    const view = await githubView(caller, shown.map(({ parsed }) => parsed));
    const repos = [];
    for (const { entry, parsed } of listed) {
      const seen = byName.get(parsed.name);
      byName.delete(parsed.name);
      const personal = isPersonalRepo(entry);
      const mine = personal && owns(entry, caller);
      // Someone else's personal repository: an administrator is told its name and its owners, nobody else is told it exists.
      if (personal && !mine) {
        if (reads) repos.push({ name: parsed.name, owners: repoOwners(entry), personal: true, mine: false });
        continue;
      }
      if (!personal && !reads && !canUseRepo(tenant, caller.email, parsed.name)) continue;
      const github = view.rows.get(parsed.name);
      repos.push({
        name: parsed.name,
        url: parsed.url,
        // Whether the GitHub App is installed on it (null: not known), and what the person asking could do on it: `use.code` says why not.
        installed: github?.installed ?? null,
        use: github?.use ?? { allowed: false, code: "unreachable", message: "" },
        // The command a run executes to prepare a fresh worktree, read from the clone by the dispatch service (`null` until there is one).
        setup: seen?.setup ?? null,
        roles: entry.roles ?? null,
        // A person is shown themselves as the owner of their own repository, never the others who added it too.
        ...(personal ? { owners: [normalizeEmail(caller.email)] } : {}),
        mine,
        state: seen?.state ?? "unknown",
        ...(seen?.error ? { error: seen.error } : {}),
        fetchedAt: seen?.fetchedAt ?? null,
      });
    }
    // A repository that left the list and is still on its way out (an assignment is working in it); told to whoever reads the whole list.
    if (reads) for (const row of byName.values()) if (row.state === "removing") repos.push({ name: row.name, url: row.url, installed: null, use: { allowed: false, code: "unreachable", message: "" }, setup: null, roles: null, mine: false, state: "removing", ...(row.error ? { error: row.error } : {}), fetchedAt: row.fetchedAt ?? null });
    const hosts = allowedRepoHosts(hostOf(tenant));
    const canShare = can(tenant, caller.email, CAPABILITY.write);
    return {
      enabled: true,
      revision,
      // May this person add a repository at all: one of their own (`repositories.add`) or, with `canShare`, one shared with roles.
      canAdd: mayAddRepos(tenant, caller.email, can),
      canShare,
      host: hosts[0],
      ...(hosts[1] ? { extraHost: hosts[1] } : {}),
      githubApp: view.githubApp,
      roles: choosable(tenant).map((name) => ({ name })),
      statusKnown: status !== null && status.enabled !== false,
      repos,
    };
  }

  /** The addresses of a request (`url`, or `urls`), each parsed; one that is not an address refuses the whole request, naming it. */
  function addressesOf(tenant, body) {
    const given = body.urls !== undefined ? body.urls : [body.url];
    const bad = (message, path) => new ChangeError(message, { code: "invalid", status: 422, problems: [{ path, message }] });
    if (!Array.isArray(given) || given.length === 0) throw bad("send an address, or a list of addresses", body.urls !== undefined ? "urls" : "url");
    if (given.length > MAX_ADD) throw bad(`at most ${MAX_ADD} repositories are added at once`, "urls");
    const seen = new Set();
    return given.map((url, i) => {
      const path = body.urls !== undefined ? `urls[${i}]` : "url";
      const parsed = parseRepoUrl(url, { host: hostOf(tenant) });
      if (!parsed.ok) throw bad(parsed.reason, path);
      if (seen.has(parsed.name)) throw bad(`${parsed.name} is in the request twice`, path);
      seen.add(parsed.name);
      return parsed;
    });
  }

  /**
   * Adds repositories by their addresses, in ONE change.
   *   shared (`shared: true`, `settings.write`, `roles` optional: none is every role): entries any role or the chosen roles are offered, as before.
   *   otherwise (`repositories.add`, LOR-940): the caller's own. A new name is appended with `owners: [caller]`; a personal entry someone else made gets the caller appended to its
   *   `owners` (a second person is never refused, and is never told who the first was); a shared entry is refused: `code: "shared"` when the caller is not offered it
   *   ("An administrator shares this repository with some roles; ask them for access"), `code: "already"` when they are.
   * @param {{ email: string, name?: string, userId?: string }} caller
   * @param {{ url?: unknown, urls?: unknown, roles?: unknown, shared?: boolean, expectedRevision?: string, note?: string }} body
   */
  async function add(caller, body = {}) {
    const cur = await current();
    const tenant = cur.tenant;
    const shares = body.shared === true;
    if (!shares && body.roles !== undefined) throw new ChangeError("roles are given with a shared repository: send shared: true, or no roles for one of your own", { code: "invalid", status: 422, problems: [{ path: "roles", message: "roles are given with a shared repository (shared: true)" }] });
    need(caller, tenant, shares ? CAPABILITY.write : CAPABILITY.addRepo, "repos.add");
    if (!tenant.features.dispatch) throw new ChangeError("this installation has no coding agents, so there are no repositories to keep", { code: "invalid", status: 422 });
    const addresses = addressesOf(tenant, body);
    const many = body.urls !== undefined;
    const answer = (added, result) => ({ ...(many ? { repos: added } : { repo: added[0] }), job: result.job ?? null, revision: result.revision });

    if (shares) {
      const taken = addresses.find((parsed) => find(tenant, parsed.name).index !== -1);
      if (taken) throw new ChangeError(`${taken.name} is already in the list`, { code: "conflict", status: 409, problems: [{ path: "url", message: `${taken.name} is already in the list` }] });
      const roles = rolesOf(tenant, body.roles);
      const entries = addresses.map((parsed) => ({ url: parsed.url, ...(roles === null ? {} : { roles }) }));
      const have = cur.config.dispatch?.repos;
      const ops = Array.isArray(have) ? entries.map((value) => ({ op: "append", path: ["dispatch", "repos"], value })) : [{ op: "set", path: ["dispatch", "repos"], value: entries }];
      const result = await change(caller, { ops, expectedRevision: body.expectedRevision, note: body.note });
      return answer(addresses.map((parsed) => ({ name: parsed.name, url: parsed.url, roles })), result);
    }

    const me = normalizeEmail(caller.email);
    // Made from the configuration read under the change's lock, so that the indexes it names are the ones it is applied to.
    const plan = (now) => {
      const ops = [];
      const entries = [];
      for (const parsed of addresses) {
        const { index, entry } = find(now.tenant, parsed.name);
        // The folder is the repository's name, so another repository with the same name cannot share it, and nobody joins an entry that is not the repository they named.
        if (entry !== undefined && parseRepoUrl(entry.url, { host: hostOf(now.tenant) }).url.toLowerCase() !== parsed.url.toLowerCase()) throw new ChangeError(`${parsed.name} is already the folder of another repository`, { code: "conflict", status: 409, problems: [{ path: "url", message: `${parsed.name} is already the folder of another repository` }] });
        if (entry === undefined) entries.push({ url: parsed.url, owners: [me] });
        else if (isPersonalRepo(entry)) {
          if (repoOwners(entry).includes(me)) throw new ChangeError(`${parsed.name} is already yours`, { code: "already", status: 409, problems: [{ path: "url", message: `${parsed.name} is already yours` }] });
          ops.push({ op: "set", path: ["dispatch", "repos", index, "owners"], value: [...repoOwners(entry), me] });
        } else if (canUseRepo(now.tenant, me, parsed.name)) {
          throw new ChangeError(`${parsed.name} is already offered to you`, { code: "already", status: 409, problems: [{ path: "url", message: `${parsed.name} is already offered to you` }] });
        } else {
          throw new ChangeError("An administrator shares this repository with some roles; ask them for access", { code: "shared", status: 409, problems: [{ path: "url", message: `${parsed.name} is shared by an administrator with some roles` }] });
        }
      }
      if (entries.length > 0) {
        const have = now.config.dispatch?.repos;
        if (Array.isArray(have)) for (const value of entries) ops.push({ op: "append", path: ["dispatch", "repos"], value });
        else ops.push({ op: "set", path: ["dispatch", "repos"], value: entries });
      }
      return ops;
    };
    const result = await change(caller, { expectedRevision: body.expectedRevision, note: body.note }, { personal: { action: "repos.add", fresh: true, plan } });
    return answer(addresses.map((parsed) => ({ name: parsed.name, url: parsed.url, roles: null, personal: true })), result);
  }

  /**
   * Removes a repository. The folder is removed by the dispatch service once nothing is working in it. A shared repository is removed with `settings.write`. A personal one is removed
   * by an owner, for themselves: they leave its owners, and the entry goes with the last of them; nobody else removes it, an administrator included (LOR-940).
   * @param {{ email: string, name?: string, userId?: string }} caller
   * @param {string} name the repository's name (its folder)
   * @param {{ expectedRevision?: string, note?: string }} [body]
   */
  async function remove(caller, name, body = {}) {
    const cur = await current();
    const tenant = cur.tenant;
    const missing = () => new ChangeError(`${String(name).slice(0, 100)} is not in the list`, { code: "not_found", status: 404 });
    const { index, entry } = tenant === null ? { index: -1 } : find(tenant, name);
    if (entry !== undefined && isPersonalRepo(entry)) {
      if (!owns(entry, caller)) {
        // Someone who may read the list knows it is there and is told it is not theirs; anyone else is told nothing of it.
        if (!can(tenant, caller.email, CAPABILITY.read)) throw missing();
        throw new ChangeError(`${name} is another person's own repository: only its owner removes it`, { code: "forbidden", status: 403 });
      }
      const me = normalizeEmail(caller.email);
      const plan = (now) => {
        const at = find(now.tenant, name);
        if (at.entry === undefined || !isPersonalRepo(at.entry) || !repoOwners(at.entry).includes(me)) throw missing();
        const rest = repoOwners(at.entry).filter((owner) => owner !== me);
        return [rest.length === 0 ? { op: "unset", path: ["dispatch", "repos", at.index] } : { op: "set", path: ["dispatch", "repos", at.index, "owners"], value: rest }];
      };
      const result = await change(caller, { expectedRevision: body.expectedRevision, note: body.note }, { personal: { action: "repos.remove", fresh: true, plan } });
      return { removed: name, job: result.job ?? null, revision: result.revision };
    }
    need(caller, tenant, CAPABILITY.write, "repos.remove");
    if (index === -1) throw missing();
    const result = await change(caller, { ops: [{ op: "unset", path: ["dispatch", "repos", index] }], expectedRevision: body.expectedRevision, note: body.note });
    return { removed: name, job: result.job ?? null, revision: result.revision };
  }

  /**
   * Changes who is offered a repository: the roles chosen, or everyone (`roles: null`, an empty list, or every role). A personal repository has owners and no roles: it is never changed this way.
   * @param {{ email: string, name?: string, userId?: string }} caller
   * @param {string} name the repository's name (its folder)
   * @param {{ roles?: unknown, expectedRevision?: string, note?: string }} body
   */
  async function setRoles(caller, name, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, "repos.roles");
    const tenant = cur.tenant;
    const { index, entry } = find(tenant, name);
    if (index === -1) throw new ChangeError(`${String(name).slice(0, 100)} is not in the list`, { code: "not_found", status: 404 });
    if (isPersonalRepo(entry)) {
      const message = owns(entry, caller) ? `${name} is a personal repository: it has owners and is offered to no roles` : `${name} is another person's own repository: only its owner changes it`;
      throw new ChangeError(message, owns(entry, caller) ? { code: "invalid", status: 422, problems: [{ path: "roles", message }] } : { code: "forbidden", status: 403 });
    }
    if (body.roles === undefined) throw new ChangeError("send the roles, or null for every role", { code: "invalid", status: 422, problems: [{ path: "roles", message: "send the roles, or null for every role" }] });
    const roles = rolesOf(tenant, body.roles);
    const path = ["dispatch", "repos", index, "roles"];
    const result = await change(caller, { ops: [roles === null ? { op: "unset", path } : { op: "set", path, value: roles }], expectedRevision: body.expectedRevision, note: body.note });
    return { repo: { name, roles }, job: result.job ?? null, revision: result.revision };
  }

  return { list, add, remove, setRoles };
}
