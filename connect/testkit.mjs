// What the client's tests share: a temporary HOME with the owner's own files in it, a fake relay (an in-process HTTP server that answers
// pair, poll, bundle and status as the head's relay does), a `run` that never reaches this machine's real services, and a snapshot of every
// file under a directory, so "byte-identical" is one comparison. Nothing here touches the real HOME.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeContext, removeTree } from "./vera.mjs";

export const TICKET = `vt_${"a".repeat(64)}`;
export const KEY = `vm_${"b".repeat(64)}`;
export const KEY2 = `vm_${"d".repeat(64)}`;

export function tempHome() {
  const root = mkdtempSync(join(tmpdir(), "vera-client-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  return { root, home, bin, cleanup: () => removeTree(root) };
}

export function put(home, rel, text, mode) {
  const path = join(home, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode) chmodSync(path, mode);
  return path;
}

/** Every entry under `dir`: its kind, mode and content hash (or link target). Equal snapshots mean byte-identical trees. */
export function snapshot(dir) {
  const out = {};
  const walk = (path, rel) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) out[rel || "."] = `link ${readlinkSync(path)}`;
    else if (stat.isDirectory()) {
      out[rel || "."] = `dir ${(stat.mode & 0o777).toString(8)}`;
      for (const entry of readdirSync(path).sort()) walk(join(path, entry), rel ? `${rel}/${entry}` : entry);
    } else out[rel] = `file ${(stat.mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  };
  walk(dir, "");
  return out;
}

/** The commands the client ran: everything is recorded and answered 0, except what `real` (a directory of fake binaries) holds. */
export function makeRun(real = null, calls = []) {
  const run = (cmd, args, options = {}) => {
    calls.push([cmd, ...args]);
    if (real && cmd.startsWith(real)) {
      const result = spawnSync(cmd, args, { encoding: "utf8", env: options.env ?? process.env, timeout: 10000 });
      return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  run.calls = calls;
  return run;
}

export function makeTestContext({ home, bin, run = makeRun(), env = {}, out = [], err = [], fetch }) {
  const ctx = makeContext({
    home,
    env: { PATH: bin, ...env },
    run,
    ...(fetch ? { fetch } : {}),
    sleep: async () => {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  ctx.lines = out;
  ctx.errLines = err;
  return ctx;
}

const content = (skills, rules) => ({ machine: "desk", receives: { memory: true, skills: true, rules: true }, skills, rules });
export const skill = (name, origin = "authored", body = `Body of ${name}.`) => ({
  name,
  origin,
  files: [
    { path: "SKILL.md", content: `---\nname: ${name}\ndescription: Use when ${name} comes up and nothing else applies.\n---\n${body}\n` },
    { path: "references/more.md", content: `More about ${name}.\n` },
    ...(origin === "product" ? [{ path: "scripts/run.sh", content: "#!/bin/sh\necho hi\n" }, { path: "notes.md", content: "A loose note.\n" }, { path: "logo.bin", contentBase64: "//4AAQ==" }] : []),
  ],
});

/**
 * A relay on loopback answering what the client calls. `state.bundle` is what the machine gets (a `skills` list and a `rules` object);
 * `state.revoked` makes every call after the pairing a 401; `state.polls` says how many pending polls come before the approval.
 */
export async function fakeRelay({ polls = 1, receives = { memory: true, skills: true, rules: true } } = {}) {
  const state = {
    bundle: { skills: [skill("on-every-machine"), skill("using-notes", "product")], rules: { profile: "Who I am.", rules: "Rule one.", writing: "", notes: "Desk notes." } },
    library: "1234567890abcdef1234567890abcdef12345678",
    revoked: false,
    /** The head's sentence for an ended key, or null while the key works. */
    ended: null,
    skipped: [],
    /** The keys the relay accepts, and the one the next approval hands out; a `{ disconnected: true }` from a live key removes it, as the head does. */
    keys: new Set([KEY]),
    nextKey: KEY,
    refuse: false,
    /** `GET /connectors`: the list the head answers, or (when set) the `{ status, body }` it answers instead; `bundleForbidden` makes the bundle a 403 as for a machine that receives neither skills nor rules. */
    connectors: [],
    connectorsAnswer: null,
    bundleForbidden: false,
    /** True: the installation has no skills service, and the bundle is the 404 the head answers then. */
    noLibrary: false,
    /** `GET /settings`: the hook switches the head answers for this machine (an id that is not there is on), or (when set) the `{ status, body }` it answers instead. */
    hooks: {},
    /** The person's hook settings the head holds (`{ gmail: { typedClosingServers } }`) or null; `POST /settings/adopt` stores the first offer, as the head does. */
    hookSettings: null,
    settingsAnswer: null,
    /** `POST /ask` records each question in `asked` (or answers `askRefusal`); each `GET /ask/<id>` takes the next of `askAnswers`, pending when none is left. */
    asked: [],
    /** The token the machine gave at pairing, and the key `POST /rotate` hands it when a test rotated it. */
    rotationToken: null,
    rotatedKey: null,
    notified: [],
    published: [],
    /** `vera project import`: the projects asked for, the pages the head says each holds, and the files put into one. */
    projects: [],
    projectPages: [],
    projectFiles: [],
    askRefusal: null,
    askAnswers: [],
    /** The keys the head grants this machine: name to `{ type, path, note, value }`; `secretRefusals` maps a name to the `{ status, body }` the head answers it with, and `secretWrites` records each PUT. */
    secrets: {},
    secretRefusals: {},
    /** The keys that ask first: their lease is a 409 with a question to wait on, until the question is read. */
    secretAsks: [],
    secretWrites: [],
    /** The leases the head made: `{ id, name, state }`, `released` once the machine gave one back with a DELETE. */
    leases: [],
    /** The `skills` MCP: names the library holds that this machine does not get, what a write is refused with (name to text), the writes taken and who made them. */
    libraryOnly: [],
    refusals: {},
    written: [],
    requests: [],
    /** What `/connect/vera.mjs` serves (a string or a Buffer), with the strong ETag the head gives it; null is a 404. */
    client: null,
    pollsLeft: polls,
    /** What the approval gives the machine and `GET /settings` names afterwards; a test changes it to change the machine's profile. */
    receives,
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      const body = text && req.headers["content-type"] !== "application/octet-stream" ? JSON.parse(text) : null;
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (status, value, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      const base = "/api/machines/remote";
      if (req.url === "/connect/vera.mjs" && req.method === "GET") {
        if (state.client === null) return json(404, { code: "NOT_FOUND" });
        const etag = `"${createHash("sha256").update(state.client).digest("hex")}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag });
          return res.end();
        }
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", etag });
        return res.end(state.client);
      }
      if (req.url === `${base}/pair` && req.method === "POST") {
        if (body.ticket !== TICKET) return json(404, { code: "TICKET_INVALID" });
        return json(200, { code: "ABCD-2345", pollToken: `vp_${"c".repeat(64)}` });
      }
      if (req.url === `${base}/pair/poll` && req.method === "POST") {
        if (state.refuse) return json(200, { status: "refused" });
        if (state.pollsLeft > 0) {
          state.pollsLeft -= 1;
          return json(200, { status: "pending" });
        }
        state.keys.add(state.nextKey);
        state.rotationToken = body.rotationToken;
        return json(200, { status: "approved", key: state.nextKey, machineId: "desk", receives: state.receives, base: `http://x${base}` });
      }
      if (req.url === `${base}/rotate` && req.method === "POST") {
        const key = state.rotatedKey;
        if (key === null || body.rotationToken !== state.rotationToken) return json(409, { code: "NO_ROTATION" });
        return json(200, { key });
      }
      const presented = String(req.headers.authorization ?? "").slice(7);
      if (!state.keys.has(presented) && !(state.revoked && presented === KEY)) return json(401, { code: "MACHINE_KEY_REQUIRED" });
      /** As the head does for a key nobody used for 90 days: 410 and the sentence, but for the cleanup notice. */
      if (state.ended !== null && !(req.url === `${base}/status` && body?.disconnected === true)) return json(410, { code: "MACHINE_KEY_ENDED", message: state.ended });
      if (req.url === `${base}/status` && body?.disconnected === true && !state.revoked) {
        state.keys.delete(presented);
        return json(200, { ok: true });
      }
      /** As the head does: a revoked key is accepted for the cleanup notice and for nothing else. */
      if (state.revoked && !(req.url === `${base}/status` && body?.disconnected === true)) return json(401, { code: "MACHINE_KEY_INVALID" });
      if (req.url === `${base}/connectors` && req.method === "GET") {
        if (state.connectorsAnswer) return json(state.connectorsAnswer.status, state.connectorsAnswer.body);
        return json(200, { connectors: state.connectors });
      }
      if (req.url === `${base}/notify` && req.method === "POST") {
        state.notified.push(body);
        return json(200, { sent: 1 });
      }
      if (req.url === `${base}/artifacts` && req.method === "POST") {
        state.published.push(body);
        return json(201, { slug: body.slug, url: `https://vera.test/artifacts/${body.slug}` });
      }
      if (req.url === `${base}/projects` && req.method === "POST") {
        state.projects.push(body);
        return json(200, { id: "a".repeat(24), instructions: body.instructions ? "set" : "kept", pages: state.projectPages });
      }
      if (req.url.startsWith(`${base}/projects/`) && req.method === "PUT") {
        const query = new URL(req.url, "http://x").searchParams;
        state.projectFiles.push({ path: query.get("path"), base: query.get("base"), text });
        return json(200, { commit: "c" });
      }
      if (req.url === `${base}/ask` && req.method === "POST") {
        if (state.askRefusal) return json(state.askRefusal.status, state.askRefusal.body);
        state.asked.push(body);
        return json(200, { id: "gate-00000000-0000-0000-0000-000000000000", deadline: "2030-01-01T00:00:00.000Z" });
      }
      if (req.url.startsWith(`${base}/ask/`) && req.method === "GET") return json(200, state.askAnswers.shift() ?? { status: "pending" });
      if (req.url === `${base}/settings` && req.method === "GET") {
        if (state.settingsAnswer) return json(state.settingsAnswer.status, state.settingsAnswer.body);
        return json(200, { ...(state.receives ? { receives: state.receives } : {}), hooks: state.hooks, hookSettings: state.hookSettings });
      }
      if (req.url === `${base}/settings/adopt` && req.method === "POST") {
        if (state.hookSettings !== null) return json(200, { adopted: false });
        state.hookSettings = body.hookSettings;
        return json(200, { adopted: true });
      }
      if (req.url === `${base}/skills/bundle` && req.method === "GET" && state.bundleForbidden) return json(403, { code: "NOT_RECEIVED" });
      if (req.url === `${base}/skills/bundle` && req.method === "GET" && state.noLibrary) return json(404, { code: "SKILLS_NOT_CONFIGURED" });
      if (req.url === `${base}/skills/bundle` && req.method === "GET") {
        const payload = content(state.bundle.skills, state.bundle.rules);
        const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
        const etag = `"${createHash("sha256").update(`${hash}\n${state.library}`).digest("hex")}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag });
          return res.end();
        }
        return json(200, { revision: hash.slice(0, 12), library: state.library, ...(state.skipped.length ? { skipped: state.skipped } : {}), ...payload }, { etag });
      }
      if (req.url === `${base}/skills/mcp` && req.method === "POST") {
        const { name, arguments: args } = body.params;
        const reply = (text, isError = false) => json(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }], isError } });
        if (name === "list_skills") return reply([...state.bundle.skills.map((s) => s.name), ...state.libraryOnly].map((n) => `- ${n} [authored; every coding agent]: A skill.`).join("\n"));
        if (name === "write_skill") {
          if (state.refusals[args.name]) return reply(`${state.refusals[args.name]}`, true);
          state.written.push({ args, agent: req.headers["x-vera-agent"] });
          const md = `---\nname: ${args.name}\ndescription: ${args.description}\n---\n${args.body}`;
          state.bundle.skills.push({ name: args.name, origin: "agent", files: [{ path: "SKILL.md", content: md }, ...(args.files ?? [])] });
          state.library = createHash("sha1").update(`${state.library}${args.name}`).digest("hex");
          return reply(`Created ${args.name} (every coding agent). It reaches this machine's skills folder at the next sync.`);
        }
      }
      if (req.url === `${base}/secrets` && req.method === "GET") return json(200, { secrets: Object.entries(state.secrets).map(([name, entry]) => ({ name, type: entry.type ?? "token", note: entry.note ?? null, path: entry.path ?? null })) });
      const leaseRoute = new RegExp(`^${base}/secrets/([a-z][a-z0-9-]*)/lease$`).exec(req.url)?.[1];
      if (leaseRoute !== undefined && req.method === "POST") {
        if (state.secretRefusals[leaseRoute]) return json(state.secretRefusals[leaseRoute].status, state.secretRefusals[leaseRoute].body);
        if (state.secretAsks.includes(leaseRoute)) return json(409, { code: "APPROVAL_REQUIRED", ask: "gate-00000000-0000-0000-0000-000000000000" });
        const entry = state.secrets[leaseRoute];
        if (!entry) return json(404, { code: "NOT_FOUND", message: "there is no such key for this machine" });
        const id = `ls_${String(state.leases.length + 1).padStart(24, "0")}`;
        state.leases.push({ id, name: leaseRoute, state: "active" });
        return json(200, { name: leaseRoute, type: entry.type ?? "token", path: entry.path ?? null, value: entry.value, lease: { id, expiresAt: "2099-01-01T00:00:00.000Z" } });
      }
      /** The owner says yes while the machine waits: the keys that asked no longer do. */
      if (req.url.startsWith(`${base}/secrets/asks/`)) {
        state.secretAsks = [];
        return json(200, { status: "answered", answer: "Allow once" });
      }
      const releaseRoute = new RegExp(`^${base}/secrets/leases/(ls_[0-9a-f]{24})$`).exec(req.url)?.[1];
      if (releaseRoute !== undefined && req.method === "DELETE") {
        if (state.releaseRefusal) return json(502, { code: "SECRETS_UNAVAILABLE" });
        const lease = state.leases.find((l) => l.id === releaseRoute);
        if (!lease) return json(404, { code: "NOT_FOUND", message: "there is no such lease for this machine" });
        lease.state = "released";
        return json(200, { released: true, lease: { id: lease.id, state: "released" } });
      }
      const secretName = new RegExp(`^${base}/secrets/([a-z][a-z0-9-]*)$`).exec(req.url)?.[1];
      if (secretName !== undefined && req.method === "PUT") {
        if (state.secretRefusals[secretName]) return json(state.secretRefusals[secretName].status, state.secretRefusals[secretName].body);
        state.secretWrites.push({ name: secretName, body, headers: req.headers });
        const created = state.secrets[secretName] === undefined;
        state.secrets[secretName] = { ...(state.secrets[secretName] ?? {}), type: body.type ?? state.secrets[secretName]?.type ?? "token", path: body.path ?? state.secrets[secretName]?.path ?? null, note: body.note ?? state.secrets[secretName]?.note ?? null, value: body.value };
        return json(created ? 201 : 200, { name: secretName, created, set: true });
      }
      if (req.url === `${base}/status` && req.method === "POST") return json(200, { ok: true });
      return json(404, { code: "NOT_FOUND" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    state,
    statuses: () => state.requests.filter((r) => r.url.endsWith("/status")).map((r) => r.body),
    clientRequests: () => state.requests.filter((r) => r.url === "/connect/vera.mjs"),
    bundleRequests: () => state.requests.filter((r) => r.url.endsWith("/skills/bundle")),
    settingsRequests: () => state.requests.filter((r) => r.url.endsWith("/settings")),
    adoptRequests: () => state.requests.filter((r) => r.url.endsWith("/settings/adopt")),
    connectorRequests: () => state.requests.filter((r) => r.url.endsWith("/connectors")),
    secretRequests: () => state.requests.filter((r) => r.url.includes("/secrets")),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * A head that answers the browser relay the way `machinesRemote.js` does: `GET /api/machines/remote/browser` lists the person's profiles, and
 * `/browser/<profile>/json/...` and the `/devtools/...` WebSockets answer for the profiles in `state.profiles` (any other is a 403). Every
 * address in an answer is the head's own, as the contract says, so a test sees the door rewrite them. A WebSocket echoes every byte it gets.
 * `/browser/<profile>/handoff` answers as the relay does: a POST opens a handoff (or is refused with `state.handoffRefusal`, a
 * `{ status, body }` when set), a GET says whether it is open (it stays open for `state.handoffPolls` asks, then ends; with
 * `state.handoffExpires` the head's clock is then past the deadline), a DELETE closes it. `state.handoffFailures` makes that many GETs a 502, `state.handoffUnanswered` opens it and answers the POST a 502.
 */
export async function fakeBrowserHead({ profiles = ["main"], key = KEY } = {}) {
  const state = { profiles: [...profiles], requests: [], upgrades: [], handoffPolls: 2, handoffExpires: false, handoffRefusal: null, handoffFailures: 0, handoffUnanswered: false, handoff: null };
  const base = "/api/machines/remote/browser";
  let origin = "";
  const server = createServer((req, res) => {
    state.requests.push({ method: req.method, url: req.url, headers: req.headers });
    const json = (status, value) => {
      res.writeHead(status, { "content-type": "application/json; charset=UTF-8" });
      res.end(JSON.stringify(value));
    };
    if (req.headers.authorization !== `Bearer ${key}`) return json(401, { code: "MACHINE_KEY_REQUIRED" });
    if (req.url === base) return json(200, state.profiles.map((name) => ({ name, purpose: `the ${name} browser`, state: "running" })));
    const [, profile, rest] = /^\/api\/machines\/remote\/browser\/([^/]+)(\/.*)?$/.exec(req.url.split("?")[0]) ?? [];
    if (!profile || !state.profiles.includes(profile)) return json(403, { code: "BROWSER_NOT_YOURS", message: "head: that browser is not yours" });
    const own = `${origin}${base}/${profile}`;
    const wsOwn = `${origin.replace("http", "ws")}${base}/${profile}`;
    if (rest === "/handoff") {
      const current = state.handoff?.profile === profile ? state.handoff : null;
      if (req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}");
          state.handoffRequests = [...(state.handoffRequests ?? []), body];
          if (state.handoffRefusal) return json(state.handoffRefusal.status ?? 200, state.handoffRefusal.body);
          const deadline = new Date(Date.now() + (body.timeoutMin ?? 20) * 60_000).toISOString();
          state.handoff = { profile, open: true, polls: state.handoffPolls, deadline };
          // The head gave up waiting after the handoff was opened, as with a browser slow to start.
          if (state.handoffUnanswered) return json(502, { code: "HANDOFF_UNAVAILABLE" });
          return json(200, { granted: true, deadline });
        });
        return undefined;
      }
      if (req.method === "DELETE") {
        if (!current?.open) return json(200, { closed: false, reason: "no handoff is open" });
        current.open = false;
        return json(200, { closed: true, profile });
      }
      if (req.method === "GET") {
        if (state.handoffFailures > 0) {
          state.handoffFailures -= 1;
          return json(502, { code: "HANDOFF_UNAVAILABLE" });
        }
        const isOpen = Boolean(current?.open && current.polls > 0);
        if (isOpen) current.polls -= 1;
        else if (current) current.open = false;
        const now = !isOpen && current && state.handoffExpires ? new Date(Date.parse(current.deadline) + 1000).toISOString() : new Date().toISOString();
        return json(200, isOpen ? { open: true, heldBy: "machine", deadline: current.deadline, now } : { open: false, heldBy: null, deadline: null, now });
      }
    }
    if (rest === "/json/version") return json(200, { Browser: "Chrome/150", webSocketDebuggerUrl: `${wsOwn}/devtools/browser/abc` });
    if (rest === "/json/list" || rest === "/json") {
      return json(200, [{ id: "p1", title: "Page", url: "https://example.org/", type: "page", webSocketDebuggerUrl: `${wsOwn}/devtools/page/p1`, devtoolsFrontendUrl: `${base}/${profile}/devtools/inspector.html?ws=${wsOwn.replace("ws://", "")}/devtools/page/p1` }]);
    }
    if (rest?.startsWith("/json/new")) return json(200, { id: "p2", via: req.method, url: decodeURIComponent(req.url.split("?")[1] ?? ""), own });
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no such endpoint");
  });
  server.on("upgrade", (req, socket) => {
    state.upgrades.push({ url: req.url, headers: req.headers });
    const profile = /^\/api\/machines\/remote\/browser\/([^/]+)\/devtools\//.exec(req.url)?.[1];
    if (req.headers.authorization !== `Bearer ${key}` || !profile || !state.profiles.includes(profile)) {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    socket.on("data", (chunk) => socket.write(chunk));
    socket.on("error", () => {});
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    state,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      for (const socket of sockets) socket.destroy();
    }),
  };
}
