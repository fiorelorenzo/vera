// LOR-1162: the run's git, through the dispatch service. An agent's `git push` and `git fetch` on a repository the GitHub App covers do not reach GitHub with a token of the agent's: they reach the run's
// channel (`/worker/<id>/git/<owner>/<repo>.git/...`, git's smart HTTP protocol), which forwards them with the run's installation token. The agent holds no token that can write: the credential helper of the
// worker image gives git the run's key for the channel and nothing for GitHub, and `GET /worker/<id>/github-token` answers with a read-only token (`run-github.mjs`). So a script the agent writes, a git alias, a
// `git -c`, a changed remote or a request made with `curl` pushes through this file or not at all, and what this file lets through is the run's own branch.
//
// What it checks, for a push (`POST .../git-receive-pack`): the commands at the head of the request, before a byte is forwarded. Each is `<old> <new> <ref>`; every one must name `refs/heads/<the run's branch>`
// and none may delete it. Another branch, a tag, a deletion or a push certificate refuses the whole push: the answer is git's own report (`ng <ref> <reason>`, and a sideband message git prints as
// `remote: ...`), so the agent reads why, and the push never reaches GitHub. A fetch (`git-upload-pack`, `info/refs`) is forwarded with the read-only token. Only the run's own repository is served.
//
// The token the push is forwarded with is the run's WRITE token (`run-github.mjs`, `tokenFor`): it is in this process and goes to GitHub, never to the agent.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** The commands of a push are a few lines; a request whose commands are not complete in this much is not one. */
const HEAD_MAX = 1024 * 1024;
/** A refused push's pack is read and thrown away so the client is answered, not reset: no more than this. */
const DRAIN_MAX = 256 * 1024 * 1024;

const ROUTE = /^\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
/** What of the client's request is passed on: nothing that names a credential or a hop. */
const FORWARDED_REQUEST = ["accept", "accept-encoding", "content-type", "content-encoding", "content-length", "git-protocol", "user-agent"];
const FORWARDED_RESPONSE = ["content-type", "content-encoding", "cache-control", "expires", "pragma", "content-length", "location", "vary"];

const pkt = (payload) => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0")), body]);
};
const FLUSH = Buffer.from("0000");

/**
 * The commands at the head of a `git-receive-pack` request, as far as `buf` shows them. `{ done: false }` while the flush that ends them has not arrived, `{ error }` for bytes that are not pkt-lines of
 * a push, else `{ done: true, commands, caps }` (`caps`: the capabilities the client named on its first command).
 * @param {Buffer} buf
 * @returns {{ done: false } | { error: string } | { done: true, commands: { old: string, new: string, ref: string }[], caps: string[] }}
 */
export function scanCommands(buf) {
  let at = 0;
  const commands = [];
  let caps = null;
  for (;;) {
    if (buf.length - at < 4) return { done: false };
    const hex = buf.toString("latin1", at, at + 4);
    if (!/^[0-9a-f]{4}$/.test(hex)) return { error: "the request does not start with git's commands" };
    const length = Number.parseInt(hex, 16);
    if (length === 0) return { done: true, commands, caps: caps ?? [] };
    if (length < 4) return { error: "the request has a packet a push does not have" };
    if (buf.length - at < length) return { done: false };
    let line = buf.toString("utf8", at + 4, at + length);
    at += length;
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      if (caps === null) caps = line.slice(nul + 1).trim().split(/\s+/).filter(Boolean);
      line = line.slice(0, nul);
    }
    line = line.replace(/\n$/, "");
    if (line.startsWith("shallow ")) continue;
    if (line.startsWith("push-cert")) return { error: "a signed push is not accepted here" };
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (\S.*)$/.exec(line);
    if (!m) return { error: "the request names an update git does not recognise" };
    commands.push({ old: m[1], new: m[2], ref: m[3] });
  }
}

/** Why a push of `commands` is not the run's own branch, or null when it is (an empty push, git's probe of a large one, is). */
export function judgePush(commands, branch) {
  const own = `refs/heads/${branch}`;
  for (const command of commands) {
    if (command.ref !== own) return `${command.ref} is not this run's branch ${branch}: an assignment publishes its own branch and nothing else`;
    if (/^0+$/.test(command.new)) return `${branch} cannot be deleted from an assignment`;
  }
  return null;
}

/** git's own answer to a push it was not allowed to make: `unpack ok`, then `ng <ref> <reason>` for every update, in the sideband when the client asked for one, with the reason as a message. */
export function refusalBody(commands, caps, reason) {
  const oneLine = reason.replace(/\s+/g, " ").slice(0, 300);
  const report = Buffer.concat([pkt("unpack ok\n"), ...commands.map((command) => pkt(`ng ${command.ref} ${oneLine}\n`)), FLUSH]);
  if (!caps.some((cap) => cap === "side-band-64k" || cap === "side-band")) return report;
  return Buffer.concat([pkt(Buffer.concat([Buffer.from([2]), Buffer.from(`refused by this assignment's channel: ${oneLine}\n`)])), pkt(Buffer.concat([Buffer.from([1]), report])), FLUSH]);
}

/** The run key a request presents: the password of HTTP Basic (what git sends after the credential helper answered) or a bearer. */
function keyOf(header) {
  const text = String(header ?? "");
  const basic = /^Basic\s+(.+)$/i.exec(text);
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    return decoded.slice(decoded.indexOf(":") + 1);
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(text);
  return bearer ? bearer[1].trim() : "";
}

/**
 * Reads the body of `req` until the commands of a push are complete, then pauses it. Resolves `{ buf, ...scan }`: `buf` is everything read so far (the commands and perhaps the start of the pack), to be
 * forwarded before the rest of the request. `ended` when the body ended first.
 */
function takeHead(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const settle = (extra) => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", reject);
      req.pause();
      const buf = Buffer.concat(chunks);
      resolve({ buf, ...(extra ?? scanCommands(buf)) });
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      const scan = scanCommands(Buffer.concat(chunks));
      if (scan.done || scan.error) return settle(scan);
      if (size > HEAD_MAX) return settle({ error: "the commands of this push are too large to read" });
    };
    const onEnd = () => settle({ error: "the request ended before its commands did" });
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", reject);
  });
}

/**
 * @param {{
 *   github: { authorize: (identifier: string, key: string) => { record?: any, status?: number, error?: string }, tokenFor: (record: any, access: "read" | "write") => Promise<{ ok: boolean, token?: string, message?: string, code?: string }> },
 *   origin?: (host: string) => string,
 *   log?: (line: string) => void,
 * }} deps `origin` is where a host's git is served (GitHub's own, `https://<host>`; a test's stand-in is plain HTTP).
 */
export function createGitBridge({ github, origin = (host) => `https://${host}`, log = () => {} }) {
  const text = (res, status, message, headers = {}) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(`${message}\n`);
  };

  /** Sends `req` (with `prefix` first, when part of its body was already read) to `url` with `token`, and the answer back. */
  function forward(req, res, { url, token, prefix = null }) {
    const target = new URL(url);
    const headers = { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` };
    for (const name of FORWARDED_REQUEST) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const up = send(target, { method: req.method, headers }, (answer) => {
      // An answer that would make git ask for a credential again is not passed on: the token is ours, the agent has none to give.
      if (answer.statusCode === 401) {
        answer.resume();
        return text(res, 502, "GitHub did not accept the run's token: an administrator should look at the GitHub app in Settings, Connections, Repositories");
      }
      const out = {};
      for (const name of FORWARDED_RESPONSE) if (answer.headers[name] !== undefined) out[name] = answer.headers[name];
      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
    });
    up.on("error", (error) => {
      if (res.headersSent) return res.destroy();
      text(res, 502, `GitHub could not be reached from the run's channel (${String(error.code ?? error.message).slice(0, 80)})`);
    });
    res.on("close", () => { if (!res.writableEnded) up.destroy(); });
    if (prefix) up.write(prefix);
    // A body that ended while its head was being read has no 'end' left for `pipe` to wait for.
    if (req.method === "GET" || req.method === "HEAD" || req.readableEnded) return up.end();
    req.pipe(up);
  }

  /** Reads and throws away the rest of a request whose push was refused, so git is answered rather than reset. */
  function drain(req) {
    return new Promise((resolve) => {
      if (req.readableEnded || req.destroyed) return resolve();
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > DRAIN_MAX) req.destroy();
      });
      req.once("end", resolve);
      req.once("close", resolve);
      req.once("error", resolve);
      req.resume();
    });
  }

  return {
    /**
     * @param {import("node:http").IncomingMessage} req
     * @param {import("node:http").ServerResponse} res
     * @param {string} identifier the run, from the route
     * @param {string} tail the rest of the route after `/git`, with its query
     */
    async handle(req, res, identifier, tail) {
      const url = new URL(tail.startsWith("/") ? tail : `/${tail}`, "http://channel.invalid");
      const route = ROUTE.exec(url.pathname);
      if (!route) return text(res, 404, "not a git address of this assignment's channel");
      const allowed = github.authorize(identifier, keyOf(req.headers.authorization));
      if (!allowed.record) {
        // 401 with a challenge is what makes git ask its credential helper, which hands it the run's key.
        return text(res, allowed.status ?? 401, allowed.error ?? "unauthorized", allowed.status === 401 ? { "www-authenticate": 'Basic realm="this assignment"' } : {});
      }
      const { record } = allowed;
      const repo = `${route[1]}/${route[2]}`;
      if (repo.toLowerCase() !== String(record.github.repo).toLowerCase()) return text(res, 403, `this assignment's channel serves ${record.github.repo} and no other repository`);
      if (!record.branch) return text(res, 409, "this assignment has no branch of its own to publish");
      const what = route[3];
      const service = what === "info/refs" ? url.searchParams.get("service") : what;
      if ((what === "info/refs") !== (req.method === "GET") || (what !== "info/refs" && req.method !== "POST") || !SERVICES.has(service ?? "")) return text(res, 405, "method or service not allowed");
      const push = service === "git-receive-pack";
      const upstream = `${origin(record.github.host)}/${record.github.repo}.git/${what}${what === "info/refs" ? `?service=${service}` : ""}`;
      const tokenOrAnswer = async (access) => {
        const made = await github.tokenFor(record, access);
        if (made.ok) return made;
        text(res, made.code === "unreachable" ? 502 : 403, made.message ?? "the run has no GitHub token");
        return null;
      };

      if (!push || what === "info/refs") {
        const made = await tokenOrAnswer(push ? "write" : "read");
        return made ? forward(req, res, { url: upstream, token: made.token }) : undefined;
      }

      // The push itself: its commands are read and judged first, and a refused one never asks Settings for a token, let alone reaches GitHub.
      if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") return text(res, 415, "a push is read uncompressed: this request is compressed");
      const head = await takeHead(req);
      if (!head.done) return void (await drain(req), text(res, 400, head.error ?? "the request did not carry a push"));
      const reason = judgePush(head.commands, record.branch);
      if (reason) {
        log(`PUSH REFUSED ${identifier}: ${head.commands.map((command) => command.ref).join(", ")}: ${reason}`);
        await drain(req);
        if (!head.caps.some((cap) => cap === "report-status" || cap === "report-status-v2")) return text(res, 403, reason);
        res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" });
        return void res.end(refusalBody(head.commands, head.caps, reason));
      }
      const made = await tokenOrAnswer("write");
      if (made) forward(req, res, { url: upstream, token: made.token, prefix: head.buf });
      else req.resume();
    },
  };
}
