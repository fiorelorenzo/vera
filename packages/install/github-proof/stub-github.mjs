// LOR-813: the stand-in for a GitHub Enterprise server that the GitHub proof (`packages/install/github-proof.mjs`) runs inside its Docker-in-Docker host.
//
// It is `github-model.mjs` (the parts of GitHub an installation's GitHub App touches) behind HTTPS, plus git smart HTTP:
//
//   the REST API     under /api/v3 and the OAuth token endpoint under /login/oauth/access_token, judged by the model: the app's signed token, installation tokens narrowed to
//                    repositories and permissions and run out after STUB_TOKEN_TTL_SEC, a person's access token (STUB_USER_TTL_SEC) with a single-use refresh token, pull requests
//                    whose author is whoever the token is
//   the browser's    what GitHub's pages do for a signed-in person, who is named by the header `x-stub-login` (the proof's stand-in for a session): the manifest form
//   pages            (`POST /settings/apps/new`, `/organizations/<org>/settings/apps/new`) answers a redirect to the manifest's `redirect_url` with a one-time code, and
//                    `GET /login/oauth/authorize` answers a redirect to the app's callback with a code
//   git smart HTTP   `git http-backend` for the repositories under STUB_GIT_ROOT (`<owner>/<name>.git`), judged by the model: HTTP Basic with an installation token narrowed to the
//                    repository, `contents` read to fetch and write to push. No other credential opens a repository, and the open one is served to anyone for a fetch
//   the proof's      `/_stub/*`, behind the header `x-stub-control` (a value the proof made): people and installations that exist on "GitHub" before the product is involved, the
//   controls         secrets the stand-in has issued (for the proof to look for them), and a replay of the oldest installation token (to show it has run out)
//
// Every request is written to STUB_LOG, one JSON line each, with who it was (`auth`: none, wrong, expired, or the kind of token and a fingerprint of it), never a token or a secret.
// This is the double of the proof, not a product file.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { createGithubModel } from "./github-model.mjs";

/** The repositories the stub serves: `private` ones need an installation token to be fetched; the open one is served to anyone for a fetch. */
export const REPOSITORIES = Object.freeze({
  "acme/widgets": { private: true, files: { "README.md": "# widgets\n", "package.json": '{ "name": "widgets", "private": true }\n', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n" } },
  "acme/gadgets": { private: true, files: { "README.md": "# gadgets\n" } },
  "acme/open": { private: false, files: { "README.md": "# open\n\nA repository this server serves to anyone.\n" } },
});

const equal = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The path of a git request as `{ owner, name, rest }`, or null: `/acme/widgets/info/refs` and `/acme/widgets.git/info/refs` are the same repository. */
export function gitPath(pathname) {
  const m = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(\/(?:info\/refs|git-upload-pack|git-receive-pack|HEAD))$/.exec(pathname);
  return m ? { owner: m[1], name: m[2], rest: m[3] } : null;
}

/** One log line: what was asked and how it was answered, with no credential in it. */
export function logLine(entry) {
  return JSON.stringify({ at: new Date().toISOString(), ...entry });
}

export function seed(root) {
  for (const [full, spec] of Object.entries(REPOSITORIES)) {
    const bare = join(root, `${full}.git`);
    if (existsSync(bare)) continue;
    mkdirSync(join(bare, ".."), { recursive: true });
    execFileSync("git", ["init", "--bare", "-q", "-b", "main", bare]);
    execFileSync("git", ["-C", bare, "config", "http.receivepack", "true"]);
    const work = mkdtempSync(join(tmpdir(), "stub-seed-"));
    try {
      execFileSync("git", ["clone", "-q", bare, work], { stdio: "ignore" });
      for (const [file, text] of Object.entries(spec.files)) writeFileSync(join(work, file), text);
      const identity = ["-c", "user.name=stub", "-c", "user.email=stub@git.stub.test"];
      execFileSync("git", ["-C", work, ...identity, "add", "."]);
      execFileSync("git", ["-C", work, ...identity, "commit", "-q", "-m", "the first commit"]);
      execFileSync("git", ["-C", work, "push", "-q", "origin", "HEAD:main"], { stdio: "ignore" });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

/** Runs `git http-backend` for one request and resolves `{ status, headers, body }`. */
function backend({ root, method, owner, name, rest, query, headers, body, user }) {
  return new Promise((resolve, reject) => {
    const env = {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: method,
      PATH_INFO: `/${owner}/${name}.git${rest}`,
      QUERY_STRING: query,
      CONTENT_TYPE: headers["content-type"] ?? "",
      CONTENT_LENGTH: String(body.length),
      REMOTE_ADDR: "127.0.0.1",
      ...(headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: headers["content-encoding"] } : {}),
      ...(headers["git-protocol"] ? { GIT_PROTOCOL: headers["git-protocol"] } : {}),
      ...(user ? { REMOTE_USER: user } : {}),
    };
    const child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", () => {});
    child.on("error", reject);
    child.on("close", () => {
      const all = Buffer.concat(out);
      let end = all.indexOf("\r\n\r\n");
      let gap = 4;
      if (end === -1) {
        end = all.indexOf("\n\n");
        gap = 2;
      }
      if (end === -1) return resolve({ status: 502, headers: {}, body: Buffer.from("bad gateway") });
      const head = all.subarray(0, end).toString("utf8").split(/\r?\n/);
      const out2 = { status: 200, headers: {}, body: all.subarray(end + gap) };
      for (const line of head) {
        const at = line.indexOf(":");
        if (at === -1) continue;
        const key = line.slice(0, at).trim().toLowerCase();
        const value = line.slice(at + 1).trim();
        if (key === "status") out2.status = Number.parseInt(value, 10) || 200;
        else out2.headers[key] = value;
      }
      resolve(out2);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(body);
  });
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * @param {{ root: string, logFile: string, host: string, control: string, model?: ReturnType<typeof createGithubModel> }} config
 *   `control` is the value of the header `x-stub-control` the proof's own calls carry, or a function that reads it (the proof copies the file in after the stand-in started).
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>}
 */
export function createHandler({ root, logFile, host, control, model = createGithubModel({ host }) }) {
  let written = 0;
  /** Writes what the model recorded since the last call: one JSON line each. */
  const flush = (extra = {}) => {
    const fresh = model.state.log.slice(written);
    written = model.state.log.length;
    for (const entry of fresh) appendFileSync(logFile, `${JSON.stringify({ ...entry, ...extra })}\n`);
  };
  const form = (text) => Object.fromEntries(new URLSearchParams(text));
  return async (req, res) => {
    const url = new URL(req.url ?? "/", `https://${host}`);
    const reply = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    const json = (status, value, headers = {}) => reply(status, { "content-type": "application/json; charset=utf-8", ...headers }, JSON.stringify(value));
    try {
      // ---- the proof's own controls
      if (url.pathname.startsWith("/_stub/")) {
        if (!equal(req.headers["x-stub-control"] ?? "", typeof control === "function" ? control() : control)) return reply(404, { "content-type": "text/plain" }, "not found\n");
        const body = req.method === "POST" ? JSON.parse((await readBody(req)).toString("utf8") || "{}") : {};
        if (req.method === "POST" && url.pathname === "/_stub/person") {
          model.addPerson(body.login, body.repos ?? {});
          return json(200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/_stub/install") {
          const entry = model.install({ account: body.account, type: body.type ?? "Organization", selection: body.selection ?? "selected", repos: body.repos ?? [] });
          return json(200, { ok: true, id: entry.id });
        }
        if (req.method === "GET" && url.pathname === "/_stub/secrets") {
          // What the stand-in has issued, for the proof to look for: the proof never needs them any other way.
          const apps = model.state.apps.map((a) => ({ clientSecret: a.clientSecret, privateKeyLine: a.pem.split("\n")[3] ?? a.pem.split("\n")[1] }));
          const tokens = [...model.state.tokens].map(([token, v]) => ({ token, kind: v.kind }));
          return json(200, { apps, tokens, refreshTokens: [...model.state.refreshes.keys()] });
        }
        if (req.method === "GET" && url.pathname === "/_stub/oldest-installation-token") {
          // A replay of the first installation token ever made: is it still good? (a token that ran out answers 401)
          const [token] = [...model.state.tokens].find(([, v]) => v.kind === "installation") ?? [];
          if (!token) return json(404, { ok: false });
          const repo = url.searchParams.get("repo") ?? "acme/widgets";
          const judged = model.judgeGit(`Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, repo, true);
          flush({ replay: true });
          return json(200, { ok: judged.ok, status: judged.status, fingerprint: model.fingerprint(token) });
        }
        if (req.method === "GET" && url.pathname === "/_stub/state") {
          return json(200, { pulls: model.state.pulls, apps: model.state.apps.map((a) => ({ slug: a.slug, name: a.name, owner: a.owner, callbackUrls: a.callbackUrls })), installations: model.state.installations, revoked: model.state.revoked.length });
        }
        return json(404, { ok: false });
      }
      // ---- GitHub's pages, for the person named by `x-stub-login`
      const manifestPage = /^(?:\/organizations\/([^/]+))?\/settings\/apps\/new$/.exec(url.pathname);
      if (req.method === "POST" && manifestPage) {
        const login = String(req.headers["x-stub-login"] ?? "");
        if (!model.state.people.has(login) && login === "") return reply(401, { "content-type": "text/plain" }, "sign in to GitHub\n");
        let manifest;
        try {
          manifest = JSON.parse(form((await readBody(req)).toString("utf8")).manifest);
        } catch {
          return reply(400, { "content-type": "text/plain" }, "the manifest is not JSON\n");
        }
        const made = model.submitManifest({ manifest, org: manifestPage[1] ?? null, login, state: url.searchParams.get("state") ?? undefined });
        model.state.log.push({ at: new Date().toISOString(), method: "POST", path: url.pathname, auth: "browser", as: login, status: 302, kind: "manifest-form", manifest: { name: manifest.name, public: manifest.public, permissions: manifest.default_permissions, redirect_url: manifest.redirect_url, callback_urls: manifest.callback_urls, setup_url: manifest.setup_url } });
        flush();
        return reply(302, { location: made.location }, "");
      }
      if (req.method === "GET" && url.pathname === "/login/oauth/authorize") {
        const login = String(req.headers["x-stub-login"] ?? "");
        const answer = model.authorize({ login, clientId: url.searchParams.get("client_id"), redirectUri: url.searchParams.get("redirect_uri"), state: url.searchParams.get("state") ?? undefined });
        model.state.log.push({ at: new Date().toISOString(), method: "GET", path: url.pathname, auth: "browser", as: login, status: answer.status, kind: "authorize" });
        flush();
        return answer.status === 302 ? reply(302, { location: answer.location }, "") : reply(answer.status, { "content-type": "text/plain" }, "not allowed\n");
      }
      // ---- the REST API and the OAuth token endpoint
      if (url.pathname.startsWith("/api/v3/") || url.pathname === "/login/oauth/access_token") {
        const path = url.pathname.startsWith("/api/v3/") ? url.pathname.slice("/api/v3".length) : url.pathname;
        const raw = req.method === "GET" || req.method === "DELETE" ? Buffer.alloc(0) : await readBody(req);
        let body;
        try {
          body = raw.length === 0 ? undefined : JSON.parse(raw.toString("utf8"));
        } catch {
          return json(400, { message: "Problems parsing JSON" });
        }
        const answered = model.handle({ method: req.method, path, headers: req.headers, body });
        flush();
        return answered.json === null ? reply(answered.status, {}, "") : json(answered.status, answered.json);
      }
      // ---- git smart HTTP
      const git = gitPath(url.pathname);
      if (git) {
        const full = `${git.owner}/${git.name}`;
        const spec = REPOSITORIES[full];
        const service = git.rest === "/info/refs" ? url.searchParams.get("service") : git.rest.slice(1);
        const push = service === "git-receive-pack";
        if (!spec) return reply(404, { "content-type": "text/plain" }, "not found\n");
        // The open repository is served to anyone for a fetch; every other request needs an installation token narrowed to this repository.
        if (!spec.private && !push && !req.headers.authorization) return await serveGit(git, req, url, "");
        const judged = model.judgeGit(req.headers.authorization, full, push);
        flush();
        if (!judged.ok) return judged.status === 401 ? reply(401, { "www-authenticate": 'Basic realm="stub"', "content-type": "text/plain" }, "authentication required\n") : reply(judged.status, { "content-type": "text/plain" }, "the token may not do this here\n");
        return await serveGit(git, req, url, "x-access-token");
      }
      return reply(404, { "content-type": "text/plain" }, "not found\n");
    } catch (error) {
      appendFileSync(logFile, `${logLine({ method: req.method, path: url.pathname, status: 500, error: String(error?.message ?? error).slice(0, 200) })}\n`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
    async function serveGit(git, req, url, user) {
      const body = await readBody(req);
      const done = await backend({ root, method: req.method, owner: git.owner, name: git.name, rest: git.rest, query: url.search.slice(1), headers: req.headers, body, user });
      return reply(done.status, done.headers, done.body);
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const root = env.STUB_GIT_ROOT ?? "/srv/git";
  const logFile = env.STUB_LOG ?? "/stub/log/requests.jsonl";
  const host = env.STUB_HOST ?? "git.stub.test";
  mkdirSync(root, { recursive: true });
  mkdirSync(join(logFile, ".."), { recursive: true });
  seed(root);
  const model = createGithubModel({ host, tokenTtlSec: Number(env.STUB_TOKEN_TTL_SEC ?? 3600), userTtlSec: Number(env.STUB_USER_TTL_SEC ?? 28800) });
  const handler = createHandler({ root, logFile, host, control: () => readFileSync(env.STUB_CONTROL_FILE ?? "/stub/control", "utf8").trim(), model });
  const server = createServer({ key: readFileSync(env.STUB_KEY ?? "/stub/tls/server.key"), cert: readFileSync(env.STUB_CERT ?? "/stub/tls/server.crt") }, handler);
  const port = Number(env.STUB_PORT ?? 443);
  server.listen(port, "0.0.0.0", () => process.stdout.write(`the GitHub stand-in listens on ${port} for ${host}\n`));
}
