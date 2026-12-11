// LOR-813: a model of the parts of GitHub that an installation's GitHub App touches, as plain functions over in-memory state. It is the double of the GitHub proof
// (`packages/install/github-proof.mjs`, served over HTTPS by `stub-github.mjs`) and of the Settings service's tests (used as their `transport`), so what the proof
// shows and what the unit tests assume are one judgement.
//
// What it knows, and nothing else:
//   the manifest flow     a manifest posted by a signed-in person (`submitManifest`) becomes a one-time code that GitHub's redirect carries; `POST /app-manifests/{code}/conversions`
//                         makes the app (id, slug, client id and secret, a real RSA key) once
//   the app's own calls   verified against the app's public key: `GET /app`, `GET /app/installations`, `GET /repos/{o}/{r}/installation`, `POST /app/installations/{id}/access_tokens`
//                         (the token is narrowed to the repositories and permissions asked for, never wider than the installation, and runs out after `tokenTtlSec`)
//   a person's own token  the web flow: `authorize` (what GitHub's page does once the person says yes) gives a code; `POST /login/oauth/access_token` turns it into an access
//                         token that runs out after `userTtlSec` and a single-use refresh token that is renewed with `grant_type=refresh_token`
//   the person's lists    `GET /user/installations`, `GET /user/installations/{id}/repositories` (LOR-941): the app's installations the person reaches and, in each, the repositories the installation covers that the
//                         person has any access to, with `permissions.push` the person's; paginated by `per_page` and `page`, the next page announced as `next`
//   the person's calls    `GET /user`, `GET /repos/{o}/{r}` (reached only where the app is installed AND the person has access: `permissions.push` is the person's), `POST .../pulls`
//                         (its author is whoever the token is: a person for a user token, the app's bot for an installation token)
//   git                   `judgeGit`: HTTP Basic with an installation token, for the repositories and the permission it was made with
//
// Every request is one entry of `log`, with who it was (`auth`: none, wrong, expired, or the kind of token and its fingerprint), never a token or a secret.
import { createHash, createPublicKey, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";

const fingerprint = (token) => createHash("sha256").update(token).digest("hex").slice(0, 8);
const slugOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "app";
const split = (full) => String(full).split("/");

/**
 * @param {{ host?: string, now?: () => number, tokenTtlSec?: number, userTtlSec?: number, refreshTtlSec?: number }} [options]
 *   `host` is the host the model plays (its web pages; its API is `https://<host>/api/v3`, or `https://api.github.com` for github.com)
 */
export function createGithubModel({ host = "git.stub.test", now = Date.now, tokenTtlSec = 3600, userTtlSec = 28800, refreshTtlSec = 15_811_200 } = {}) {
  const state = {
    people: new Map(), // login -> { repos: { "owner/name": "read" | "write" } }
    installations: [], // { id, account, type, selection, repos: ["owner/name"] }
    manifests: new Map(), // code -> { manifest, org, login, state }
    apps: [], // { id, slug, name, clientId, clientSecret, pem, publicKey, owner, permissions }
    codes: new Map(), // authorization code -> { login, clientId, redirectUri }
    tokens: new Map(), // token -> { kind: "installation" | "user", ... , expires }
    refreshes: new Map(), // refresh token -> { login, clientId, used }
    pulls: [], // { repo, number, title, head, base, author, via }
    revoked: [],
    log: [],
    publicRepos: new Set(), // repositories GitHub serves to anyone
    nextId: 100,
  };
  const id = () => (state.nextId += 1);

  const record = (entry) => state.log.push({ at: new Date(now()).toISOString(), ...entry });

  // ---- setup (what exists on GitHub before the product is involved) ----------------------------------------------------

  /** A person with a GitHub account: `repos` maps `owner/name` to `read` or `write`. */
  const addPerson = (login, repos = {}) => state.people.set(login, { repos: { ...repos } });
  /** The app installed on an account (a person or an organisation), on `repos` (or all its repositories when `selection` is `all`). */
  function install({ account, type = "Organization", selection = "selected", repos = [], appSlug }) {
    const app = appSlug ? state.apps.find((a) => a.slug === appSlug) : state.apps.at(-1);
    const entry = { id: id(), account, type, selection, repos: [...repos], appId: app?.id ?? null };
    state.installations.push(entry);
    return entry;
  }

  // ---- the manifest flow -----------------------------------------------------------------------------------------------

  /** What GitHub does when a signed-in person posts the manifest and says yes: the address the browser is sent to, with a one-time code and the state. */
  function submitManifest({ manifest, org = null, login = "an-admin", state: given }) {
    const code = randomBytes(10).toString("hex");
    state.manifests.set(code, { manifest, org, login });
    const url = new URL(manifest.redirect_url);
    url.searchParams.set("code", code);
    if (given) url.searchParams.set("state", given);
    return { location: url.toString(), code };
  }

  function convert(code) {
    const made = state.manifests.get(code);
    state.manifests.delete(code);
    if (!made) return { status: 404, json: { message: "Not Found" } };
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
    const app = {
      id: id(),
      slug: slugOf(made.manifest.name),
      name: made.manifest.name,
      clientId: `Iv1.${randomBytes(8).toString("hex")}`,
      clientSecret: randomBytes(20).toString("hex"),
      pem: privateKey,
      publicKey,
      owner: { login: made.org ?? made.login, type: made.org ? "Organization" : "User" },
      permissions: made.manifest.default_permissions ?? {},
      callbackUrls: made.manifest.callback_urls ?? [],
    };
    state.apps.push(app);
    return { status: 201, json: { id: app.id, slug: app.slug, name: app.name, client_id: app.clientId, client_secret: app.clientSecret, webhook_secret: null, pem: app.pem, owner: app.owner, html_url: `https://${host}/apps/${app.slug}`, permissions: app.permissions } };
  }

  // ---- who is asking ---------------------------------------------------------------------------------------------------

  /** `{ kind: "none" | "app" | "user" | "installation" | "wrong" | "expired", ... }` for an `authorization` header. */
  function whoIs(headers = {}) {
    const raw = String(headers.authorization ?? "");
    if (raw === "") return { kind: "none" };
    const m = /^(?:Bearer|token)\s+(\S+)$/i.exec(raw);
    if (!m) return { kind: "wrong" };
    const token = m[1];
    if (token.split(".").length === 3) {
      const [h, p, s] = token.split(".");
      let claims;
      try {
        claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
      } catch {
        return { kind: "wrong" };
      }
      const app = state.apps.find((a) => a.clientId === claims.iss || String(a.id) === String(claims.iss));
      if (!app) return { kind: "wrong" };
      const verify = createVerify("RSA-SHA256").update(`${h}.${p}`);
      if (!verify.verify(createPublicKey(app.publicKey), Buffer.from(s, "base64url"))) return { kind: "wrong" };
      const at = Math.floor(now() / 1000);
      if (typeof claims.exp !== "number" || claims.exp <= at || claims.exp - at > 600 || typeof claims.iat !== "number" || claims.iat > at + 60) return { kind: "expired" };
      return { kind: "app", app };
    }
    const entry = state.tokens.get(token);
    if (!entry) return { kind: "wrong" };
    if (entry.expires !== null && entry.expires <= now()) return { kind: "expired", fingerprint: fingerprint(token), tokenKind: entry.kind };
    return { ...entry, fingerprint: fingerprint(token), token };
  }

  const installationOfRepo = (full, appId) => {
    const [owner] = split(full);
    return state.installations.find((i) => (appId == null || i.appId === appId) && i.account.toLowerCase() === owner.toLowerCase() && (i.selection === "all" || i.repos.some((r) => r.toLowerCase() === full.toLowerCase())));
  };
  /** `[full name, level]` of the repositories of the installation `inst` that `login` has any access to: the installation's own list, or all of its account's when it covers them all. */
  const reachedBy = (login, inst) =>
    Object.entries(state.people.get(login)?.repos ?? {})
      .filter(([full]) => split(full)[0].toLowerCase() === inst.account.toLowerCase() && (inst.selection === "all" || inst.repos.some((r) => r.toLowerCase() === full.toLowerCase())))
      .sort(([a], [b]) => a.localeCompare(b));
  const personLevel = (login, full) => {
    const person = state.people.get(login);
    const key = Object.keys(person?.repos ?? {}).find((k) => k.toLowerCase() === full.toLowerCase());
    return key ? person.repos[key] : null;
  };

  // ---- the requests ----------------------------------------------------------------------------------------------------

  /**
   * One request. `path` is the API path without its prefix (`/user`) or an OAuth path (`/login/oauth/access_token`); returns `{ status, json }`.
   * @param {{ method: string, path: string, headers?: Record<string, string>, body?: any }} request
   */
  function handle({ method, path, headers = {}, body, query = {} }) {
    const who = whoIs(headers);
    const done = (status, json, extra = {}) => {
      record({ method, path, auth: who.kind === "installation" || who.kind === "user" ? `${who.kind}:${who.fingerprint}` : who.kind, ...(who.login ? { as: who.login } : {}), status, ...extra });
      return { status, json };
    };
    /** A list answered a page at a time, as GitHub does: `per_page` (at most 100, 30 by default) and `page`; `next` is the page number that follows, when there is one. */
    const paged = (items, wrap, extra = {}) => {
      const perPage = Math.min(100, Math.max(1, Number(query.per_page) || 30));
      const page = Math.max(1, Number(query.page) || 1);
      const slice = items.slice((page - 1) * perPage, page * perPage);
      return { ...done(200, wrap(slice), { page, ...extra }), next: page * perPage < items.length ? page + 1 : null };
    };
    // ---- OAuth (the web flow), judged by the client's id and secret in the body, never by a bearer
    if (method === "POST" && path === "/login/oauth/access_token") {
      const app = state.apps.find((a) => a.clientId === body?.client_id && a.clientSecret === body?.client_secret);
      if (!app) return done(200, { error: "incorrect_client_credentials" }, { kind: "oauth" });
      if (body.grant_type === "refresh_token") {
        const refresh = state.refreshes.get(body.refresh_token);
        if (!refresh || refresh.used || refresh.clientId !== app.clientId || refresh.expires <= now()) return done(200, { error: "bad_refresh_token" }, { kind: "oauth", grant: "refresh" });
        refresh.used = true;
        return done(200, issueUser(app, refresh.login), { kind: "oauth", grant: "refresh", as: refresh.login });
      }
      const code = state.codes.get(body?.code);
      state.codes.delete(body?.code);
      if (!code || code.clientId !== app.clientId || (body.redirect_uri && code.redirectUri !== body.redirect_uri)) return done(200, { error: "bad_verification_code" }, { kind: "oauth", grant: "code" });
      return done(200, issueUser(app, code.login), { kind: "oauth", grant: "code", as: code.login });
    }
    if (method === "DELETE" && /^\/applications\/[^/]+\/token$/.test(path)) {
      const app = state.apps.find((a) => path.includes(a.clientId));
      const basic = /^Basic\s+(.+)$/i.exec(String(headers.authorization ?? ""));
      const [cid, secret] = basic ? Buffer.from(basic[1], "base64").toString("utf8").split(":") : [];
      if (!app || cid !== app.clientId || secret !== app.clientSecret) return done(401, { message: "Bad credentials" });
      state.tokens.delete(body?.access_token);
      state.revoked.push(fingerprint(String(body?.access_token ?? "")));
      return done(204, null);
    }
    // ---- the manifest's conversion: no credentials, the one-time code is the proof
    const conversion = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
    if (method === "POST" && conversion) {
      const made = convert(conversion[1]);
      return done(made.status, made.json, { kind: "manifest" });
    }
    // ---- the app's own calls
    if (path === "/app" || path === "/app/installations" || /^\/app\/installations\/\d+\/access_tokens$/.test(path) || /^\/repos\/[^/]+\/[^/]+\/installation$/.test(path)) {
      if (who.kind !== "app") return done(401, { message: who.kind === "expired" ? "'Expiration time' claim ('exp') must be a numeric value representing the future time at which the assertion expires" : "A JSON web token could not be decoded" });
      const app = who.app;
      if (method === "GET" && path === "/app") return done(200, { id: app.id, slug: app.slug, name: app.name, owner: app.owner });
      if (method === "GET" && path === "/app/installations") {
        return done(200, state.installations.filter((i) => i.appId === app.id).map((i) => ({ id: i.id, account: { login: i.account, type: i.type }, repository_selection: i.selection, html_url: `https://${host}/${i.type === "Organization" ? `organizations/${i.account}/` : ""}settings/installations/${i.id}` })));
      }
      const forRepo = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
      if (method === "GET" && forRepo) {
        const found = installationOfRepo(`${forRepo[1]}/${forRepo[2]}`, app.id);
        return found ? done(200, { id: found.id, account: { login: found.account } }) : done(404, { message: "Not Found" });
      }
      const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
      if (method === "POST" && mint) {
        const inst = state.installations.find((i) => i.id === Number(mint[1]) && i.appId === app.id);
        if (!inst) return done(404, { message: "Not Found" });
        const asked = Array.isArray(body?.repositories) ? body.repositories : null;
        const repos = asked ? asked.map((name) => `${inst.account}/${name}`) : inst.selection === "all" ? ["*"] : inst.repos;
        if (asked && repos.some((full) => !installationOfRepo(full, app.id))) return done(422, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." });
        const permissions = { metadata: "read", ...(body?.permissions ?? app.permissions) };
        for (const [name, level] of Object.entries(permissions)) if (app.permissions[name] === undefined || (level === "write" && app.permissions[name] !== "write")) return done(422, { message: `The permissions requested are not granted to this installation.` });
        const token = `ghs_${randomBytes(18).toString("hex")}`;
        const expires = now() + tokenTtlSec * 1000;
        state.tokens.set(token, { kind: "installation", appId: app.id, installation: inst.id, repos, permissions, expires, login: null });
        return done(201, { token, expires_at: new Date(expires).toISOString(), permissions, repository_selection: asked ? "selected" : inst.selection, ...(asked ? { repositories: asked.map((name) => ({ name, full_name: `${inst.account}/${name}` })) } : {}) }, { narrowedTo: repos.join(","), permissions: JSON.stringify(permissions) });
      }
    }
    // ---- a public repository is read by anyone
    const anonymous = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
    if (method === "GET" && anonymous && who.kind === "none") {
      const full = `${anonymous[1]}/${anonymous[2]}`;
      return state.publicRepos.has(full) ? done(200, { full_name: full, private: false, default_branch: "main" }) : done(404, { message: "Not Found" });
    }
    // ---- a person's own calls
    if (who.kind === "none" || who.kind === "wrong" || who.kind === "expired" || who.kind === "app") return done(401, { message: "Bad credentials" });
    if (who.kind === "user") {
      if (method === "GET" && path === "/user") return done(200, { login: who.login, type: "User" });
      // The installations of the app that the person reaches (an account they have a repository in), and the repositories of one that they can reach through it.
      if (method === "GET" && path === "/user/installations") {
        const mine = state.installations.filter((i) => i.appId === who.appId && reachedBy(who.login, i).length > 0);
        return paged(mine, (slice) => ({ total_count: mine.length, installations: slice.map((i) => ({ id: i.id, account: { login: i.account, type: i.type }, repository_selection: i.selection })) }));
      }
      const reach = /^\/user\/installations\/(\d+)\/repositories$/.exec(path);
      if (method === "GET" && reach) {
        const inst = state.installations.find((i) => i.id === Number(reach[1]) && i.appId === who.appId);
        if (!inst) return done(404, { message: "Not Found" });
        const repos = reachedBy(who.login, inst);
        return paged(repos, (slice) => ({ total_count: repos.length, repository_selection: inst.selection, repositories: slice.map(([full, level]) => ({ name: split(full)[1], full_name: full, private: !state.publicRepos.has(full), permissions: { pull: true, push: level === "write", admin: false } })) }));
      }
      const repoRead = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
      if (method === "GET" && repoRead) {
        const full = `${repoRead[1]}/${repoRead[2]}`;
        const level = personLevel(who.login, full);
        const appInstalled = installationOfRepo(full, who.appId);
        if (!level || !appInstalled) return done(404, { message: "Not Found" });
        return done(200, { full_name: full, default_branch: "main", private: true, permissions: { pull: true, push: level === "write", admin: false } });
      }
      const pulls = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path);
      if (method === "POST" && pulls) {
        const full = `${pulls[1]}/${pulls[2]}`;
        if (personLevel(who.login, full) !== "write" || !installationOfRepo(full, who.appId)) return done(404, { message: "Not Found" });
        return openPull(full, body, who, done);
      }
    }
    if (who.kind === "installation") {
      const pulls = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path);
      if (method === "POST" && pulls) {
        const full = `${pulls[1]}/${pulls[2]}`;
        if (!who.repos.some((r) => r === "*" || r.toLowerCase() === full.toLowerCase()) || who.permissions.pull_requests !== "write") return done(403, { message: "Resource not accessible by integration" });
        return openPull(full, body, who, done);
      }
      const repoRead = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
      if (method === "GET" && repoRead) {
        const full = `${repoRead[1]}/${repoRead[2]}`;
        if (!who.repos.some((r) => r === "*" || r.toLowerCase() === full.toLowerCase())) return done(404, { message: "Not Found" });
        return done(200, { full_name: full, default_branch: "main", private: true, permissions: { pull: true, push: who.permissions.contents === "write" } });
      }
    }
    return done(404, { message: "Not Found" });
  }

  function issueUser(app, login) {
    const access = `ghu_${randomBytes(18).toString("hex")}`;
    const refresh = `ghr_${randomBytes(18).toString("hex")}`;
    state.tokens.set(access, { kind: "user", appId: app.id, login, expires: now() + userTtlSec * 1000 });
    state.refreshes.set(refresh, { login, clientId: app.clientId, used: false, expires: now() + refreshTtlSec * 1000 });
    return { access_token: access, expires_in: userTtlSec, refresh_token: refresh, refresh_token_expires_in: refreshTtlSec, token_type: "bearer", scope: "" };
  }

  function openPull(full, body, who, done) {
    const number = state.pulls.filter((p) => p.repo === full).length + 1;
    const author = who.kind === "user" ? who.login : `${state.apps.find((a) => a.id === who.appId)?.slug ?? "app"}[bot]`;
    const pull = { repo: full, number, title: String(body?.title ?? ""), head: String(body?.head ?? ""), base: String(body?.base ?? ""), draft: body?.draft === true, author, via: who.kind };
    state.pulls.push(pull);
    return done(201, { number, html_url: `https://${host}/${full}/pull/${number}`, title: pull.title, state: "open", user: { login: author }, head: { ref: pull.head }, base: { ref: pull.base }, draft: pull.draft }, { pull: { number, author, via: who.kind } });
  }

  /** What the browser does at GitHub's authorize page when the signed-in person `login` says yes: the address it is sent back to. */
  function authorize({ login, clientId, redirectUri, state: given }) {
    const app = state.apps.find((a) => a.clientId === clientId);
    if (!app || !state.people.has(login)) return { status: 404 };
    if (!app.callbackUrls.includes(redirectUri)) return { status: 422 };
    const code = randomBytes(10).toString("hex");
    state.codes.set(code, { login, clientId, redirectUri });
    const url = new URL(redirectUri);
    url.searchParams.set("code", code);
    if (given) url.searchParams.set("state", given);
    return { status: 302, location: url.toString() };
  }

  /**
   * What git over HTTP is told for a repository: `{ ok, status, kind, fingerprint? }`. Only an installation token opens a repository: reading needs its `contents` (read or
   * write), pushing needs `contents` write, and the repository must be one the token was narrowed to. Anything else is a 401 (no credentials, wrong, expired) or a 403/404.
   */
  function judgeGit(authorization, full, push) {
    const basic = /^Basic\s+(.+)$/i.exec(String(authorization ?? ""));
    if (!basic) {
      const entry = { kind: "none" };
      record({ method: "git", path: full, auth: "none", op: push ? "push" : "fetch", status: 401 });
      return { ok: false, status: 401, ...entry };
    }
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const who = whoIs({ authorization: `Bearer ${decoded.slice(decoded.indexOf(":") + 1)}` });
    const auth = who.kind === "installation" || who.kind === "user" ? `${who.kind}:${who.fingerprint}` : who.kind === "expired" ? `expired:${who.fingerprint ?? ""}` : who.kind;
    const say = (status, ok) => {
      record({ method: "git", path: full, auth, op: push ? "push" : "fetch", status });
      return { ok, status, kind: who.kind, ...(who.fingerprint ? { fingerprint: who.fingerprint } : {}) };
    };
    if (who.kind !== "installation") return say(401, false);
    if (!who.repos.some((r) => r === "*" || r.toLowerCase() === full.toLowerCase())) return say(404, false);
    if (push && who.permissions.contents !== "write") return say(403, false);
    if (!who.permissions.contents) return say(403, false);
    return say(200, true);
  }

  return { host, state, addPerson, install, submitManifest, authorize, handle, judgeGit, whoIs, fingerprint };
}

/**
 * The model as the Settings service's `transport` (`githubFetch`'s shape): a URL under `https://api.github.com`, `https://<host>/api/v3` or `https://<host>/login/oauth` is
 * answered by `model.handle`. Anything else is a connection that fails, like an address nothing listens on.
 */
export function modelTransport(model) {
  return async ({ method = "GET", url, headers = {}, body }) => {
    const target = new URL(url);
    let path = target.pathname;
    if (target.hostname === "api.github.com") {
      /* the path is the API's */
    } else if (target.hostname === model.host && path.startsWith("/api/v3/")) {
      path = path.slice("/api/v3".length);
    } else if (target.hostname === model.host && path.startsWith("/login/oauth/")) {
      /* the OAuth part is on the web origin */
    } else {
      throw new Error(`nothing listens at ${target.hostname}`);
    }
    const lowered = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
    const query = Object.fromEntries(target.searchParams);
    const { status, json, next = null } = model.handle({ method, path, headers: lowered, body, query });
    if (next === null) return { status, json, next: null };
    const following = new URL(target);
    following.searchParams.set("page", String(next));
    return { status, json, next: following.toString() };
  };
}
