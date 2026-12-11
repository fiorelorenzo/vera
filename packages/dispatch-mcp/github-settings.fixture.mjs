// A fake of the Settings service's GitHub App routes for the tests of LOR-813 (no GitHub, no real Settings): a real HTTP listener on loopback that checks what a real one checks of the
// caller (the bearer, a signed identity for audience `settings`) and answers the four routes dispatch uses with values that are DISTINCT on purpose, so a test can tell which one reached
// where: `ghs_narrow_<n>_<repo>` is the run's write token (only the push bridge holds it), `ghs_read_<n>_<repo>` the read-only one an agent can reach, `ghs_clone_<n>_<repo>` the clone token, and `USER_TOKEN` / `APP_SECRET` are what the real service holds and
// must never be given to anything of dispatch's. Not a test.
import { createServer } from "node:http";
import { verifyIdentity } from "@assistant/core/identity.mjs";

export const SETTINGS_KEY = "fake-settings-bearer";
export const USER_TOKEN = "ghu_THE_PERSONS_OWN_TOKEN";
export const APP_SECRET = "-----BEGIN PRIVATE KEY----- THE_APPS_SECRET";

/**
 * @param {{ identityKey: string, expiresInMs?: number, now?: () => number }} options
 *   `rules.access(request)` answers an access question (default: allowed); `rules.token(request)` may return `{ status, body }` to refuse a token request;
 *   `rules.pullRequest(request)` the same for a pull request. A request is `{ path, body, uid, email }`.
 */
export async function startFakeSettings({ identityKey, expiresInMs = 60 * 60_000, now = Date.now }) {
  const requests = [];
  const rules = { access: () => ({ allowed: true, code: "ok", message: "" }), token: () => null, pullRequest: () => null };
  let issued = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${SETTINGS_KEY}`) return send(401, { ok: false, code: "unauthorized", message: "no" });
      const checked = verifyIdentity(req.headers["x-assistant-identity"], identityKey, { aud: "settings" });
      if (!checked.ok) return send(401, { ok: false, code: "unauthorized", message: "identity refused" });
      const request = { path: req.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"), uid: checked.identity.userId, email: checked.identity.email };
      requests.push(request);
      const slug = String(request.body.repo ?? "").replace("/", "_");
      if (req.url === "/v1/github/access") return send(200, rules.access(request));
      if (req.url === "/v1/github/run-token" || req.url === "/v1/github/clone-token") {
        const refused = rules.token(request);
        if (refused) return send(refused.status, refused.body);
        issued += 1;
        const kind = req.url.endsWith("clone-token") ? "clone" : request.body.access === "write" ? "narrow" : "read";
        return send(200, { token: `ghs_${kind}_${issued}_${slug}`, expiresAt: new Date(now() + expiresInMs).toISOString() });
      }
      if (req.url === "/v1/github/pull-request") {
        const refused = rules.pullRequest(request);
        if (refused) return send(refused.status, refused.body);
        // What the real service does with the person's own token stays inside it: only the number and the address come out.
        return send(200, { number: 7, url: `https://${request.body.host}/${request.body.repo}/pull/7`, state: "open" });
      }
      return send(404, { ok: false, code: "not_found", message: "no such route" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    rules,
    /** Forgets the requests and the tokens issued so far, and puts the default rules back. */
    reset() {
      requests.length = 0;
      issued = 0;
      Object.assign(rules, { access: () => ({ allowed: true, code: "ok", message: "" }), token: () => null, pullRequest: () => null });
    },
    only: (path) => requests.filter((r) => r.path === path),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
