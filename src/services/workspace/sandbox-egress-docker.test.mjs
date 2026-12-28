// The way out of a run against a real container engine, the real sandbox guard and the real image's entry: a run has no network interface, and the person's own socket, bound read-only, is
// how `curl` reaches a public site, is refused a private address and the installation's own services, and how a key it never sees is added to a request. The proxy is this process's own
// (`createSandboxEgress`), on the directory the container is given; the public site is a stand-in on 127.0.0.2 that the test's resolver names and the proxy's judge calls public (CI's runners may
// have no public egress at all). Needs the daemon's socket and a sandbox image built from this tree (`VERA_TEST_SANDBOX_IMAGE`, else a local `vera-sandbox`: CI builds `deploy/sandbox/Dockerfile`).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isIP } from "node:net";
import { createSecureContext } from "node:tls";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needs, needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { createAuthority } from "../../shared/egress-ca.mjs";
import { TAR_END, tarHeader, tarPadding } from "../code-reader/tar.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { MEMBER, OWNER, VALUE, makeBroker } from "../secrets-broker/broker.fixture.mjs";
import { createSandboxEgress } from "../sandbox-egress/egress.mjs";
import { dockerClient, sandboxRuntime } from "./docker-api.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createWorkspace } from "./workspace.mjs";

const DAEMON = "/var/run/docker.sock";
function localSandboxImage() {
  if (process.env.VERA_TEST_SANDBOX_IMAGE) return process.env.VERA_TEST_SANDBOX_IMAGE;
  for (const reference of ["*/*/vera-sandbox", "*/vera-sandbox", "vera-sandbox"]) {
    const r = spawnSync("docker", ["image", "ls", "--filter", `reference=${reference}`, "--format", "{{.ID}}"], { encoding: "utf8" });
    const id = r.status === 0 ? r.stdout.split("\n").find(Boolean) : null;
    if (id) return id;
  }
  return null;
}
const IMAGE = existsSync(DAEMON) ? localSandboxImage() : null;
/** An image from before the way out has no forwarder in it: that is the build to make, not a failure of the code. */
const hasForwarder = () => IMAGE !== null && spawnSync("docker", ["run", "--rm", "--entrypoint", "test", IMAGE, "-f", "/usr/local/lib/vera/egress-forward.mjs"]).status === 0;
const SKIP = needsProc() || needs("the container engine's socket and a sandbox image built from this tree (VERA_TEST_SANDBOX_IMAGE, or a vera-sandbox image built from deploy/sandbox/Dockerfile in the local Docker)", hasForwarder);

const JOBS = { cpus: 1, memoryMb: 1024, timeoutSeconds: 120, outputMb: 50, homeMb: 5120, concurrentPerPerson: 4, totalMemoryMb: 8192 };
const PUBLIC = "127.0.0.2";
const OWN = "127.0.0.9";
const NAMES = { "public.example.test": [PUBLIC], "api-a.vera.test": [PUBLIC], "registry.vera.test": [PUBLIC], "private.example.test": ["10.1.2.3"], "vera.example.test": [OWN] };
const KEY = `${VALUE}-linear`;
const A = { userId: "uA", voice: "chat", email: OWNER };
const B = { userId: "uB", voice: "chat", email: MEMBER };

// By this file's own tenant name (`eg`): the files of a suite run side by side, and another file's run is not a leftover of this one's.
const leftovers = () => spawnSync("docker", ["ps", "-aq", "--filter", "label=com.vera.sandbox=true", "--filter", "name=vera-sandbox-eg--"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);

describe("a run's way out, in a real container", { skip: SKIP }, () => {
  let dir;
  let umask;
  let guard;
  let sandbox;
  let egress;
  let broker;
  let web;
  let api;
  let authority;
  let registry;
  let data;
  const hits = { web: [], api: [], registry: [] };
  const refusals = [];

  before(async () => {
    // The container's user is uid 1000; a test run as another uid lets it into what the test makes.
    umask = process.umask(0);
    dir = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-egress-docker-")));
    data = join(dir, "data");
    const sockets = join(dir, "sockets");
    mkdirSync(sockets, { mode: 0o777 });

    web = createHttpServer((req, res) => {
      hits.web.push({ url: req.url, host: req.headers.host });
      res.writeHead(200).end("hello from the public site");
    });
    await new Promise((resolve) => web.listen(0, PUBLIC, resolve));
    authority = createAuthority(["vera.test"], { commonName: "Test public CA" });
    api = createHttpsServer({ SNICallback: (_name, cb) => cb(null, createSecureContext(authority.issue("api-a.vera.test"))) }, (req, res) => {
      hits.api.push({ path: req.url, apiKey: req.headers["x-api-key"] ?? null });
      res.writeHead(200).end("api answered");
    });
    await new Promise((resolve) => api.listen(0, PUBLIC, resolve));

    registry = createHttpsServer({ SNICallback: (name, cb) => cb(null, createSecureContext(authority.issue(name))) }, (req, res) => {
      hits.registry.push({ method: req.method, path: req.url });
      res.writeHead(200).end("registry answered");
    });
    await new Promise((resolve) => registry.listen(0, PUBLIC, resolve));

    broker = makeBroker();
    broker.seal("linear-api", KEY);
    broker.edit((text) => `${text}
  linear-api:
    file: secrets/linear-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api-a.vera.test:${api.address().port}"], header: X-Api-Key }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
    egress = createSandboxEgress({
      dir: sockets,
      logDir: join(dir, "egress-logs"),
      broker: broker.broker,
      registries: ["registry.vera.test"],
      registryPort: registry.address().port,
      ownNames: ["vera.example.test"],
      resolve: async (host) => {
        if (isIP(host)) return [host];
        if (NAMES[host]) return NAMES[host];
        throw new Error(`ENOTFOUND ${host}`);
      },
      isPublic: (address) => address === PUBLIC || address === OWN,
      // The stand-ins are on ports of their own; 22 and the like stay refused, as in an installation.
      portAllowed: (port) => port === 80 || port === 443 || port === web?.address().port || port === api?.address().port,
      upstreamTls: { ca: authority.certPem },
      modes: { dir: 0o755, socket: 0o666 },
      now: broker.now,
    });

    const workspace = createWorkspace({ dir: data });
    const policy = sandboxPolicyFromTenant({ id: "eg", workspace: { jobs: JOBS } }, { image: IMAGE, workspaceRoot: realpathSync(data), egressRoot: sockets });
    const socket = join(dir, "guard.sock");
    guard = serve({ policy, socket, upstream: DAEMON, log: (line) => (String(line).includes("refused") ? refusals.push(line) : undefined) });
    await new Promise((resolve) => (guard.listening ? resolve() : guard.once("listening", resolve)));
    sandbox = createSandbox({ workspace, runs: sandboxRuntime(dockerClient({ socketPath: socket })), tenantId: "eg", image: IMAGE, hostRoot: realpathSync(data), egress: { root: sockets, control: egress }, jobs: JOBS, checks: { registries: ["registry.vera.test"], concurrentPerProject: 1, diskMb: 512 } });
  });

  after(async () => {
    guard?.close();
    await egress?.close();
    await new Promise((resolve) => (web?.closeAllConnections?.(), web ? web.close(resolve) : resolve()));
    await new Promise((resolve) => (api?.closeAllConnections?.(), api ? api.close(resolve) : resolve()));
    await new Promise((resolve) => (registry?.closeAllConnections?.(), registry ? registry.close(resolve) : resolve()));
    broker?.cleanup();
    rmSync(dir, { recursive: true, force: true });
    process.umask(umask);
  });

  test("a project's check runs on the unpacked copy, reads the listed registry through its socket, writes nothing to it and reaches nothing else", async () => {
    const url = `https://registry.vera.test:${registry.address().port}/left-pad`;
    const content = Buffer.from("from the copy\n");
    const fill = async (work) => writeFileSync(join(work, "tree.tar"), Buffer.concat([tarHeader({ name: Buffer.from("app/note.txt"), size: content.length, mode: 0o644, type: "0" }), content, tarPadding(content.length), TAR_END]), { mode: 0o644 });
    // The copy and the home the run makes are the container's (uid 1000, the service's own in an installation): opened so a test run as another uid can remove them.
    const command = `cat note.txt; curl -sS ${url}; echo; curl -sS -o /dev/null -w 'put %{http_code}\\n' -X PUT -d x ${url}; curl -sS -o /dev/null -w 'web %{http_code}\\n' http://public.example.test:${web.address().port}/; { env | grep -c VERA_ || true; } | sed 's/^/keys /'; test ! -e /work/tree.tar && echo 'archive gone' || true; chmod -R a+rwX /work/repo "$HOME"`;
    const seen = hits.web.length;
    const out = await sandbox.check({ ...A, project: "a".repeat(24) }, { command, folder: "app" }, fill);
    assert.equal(out.ok, true, out.error);
    assert.equal(out.exitCode, 0, out.output);
    assert.equal(out.output, "from the copy\nregistry answered\nput 403\nweb 403\nkeys 0\narchive gone\n");
    assert.deepEqual(hits.registry, [{ method: "GET", path: "/left-pad" }]);
    assert.equal(hits.web.length, seen);
    assert.deepEqual([out.setupFailed, out.refused], [undefined, ["public.example.test"]], "the setup was done, and the host it was refused is told apart from the publish");
    assert.deepEqual(readdirSync(join(dir, "sockets")).filter((name) => name.startsWith("r-")), [], "the check's socket went with it");
    assert.deepEqual(leftovers(), [], "no container is left after a check");
    assert.deepEqual(refusals, [], "the guard refused nothing the service asked");
    assert.deepEqual(readdirSync(join(data, "scratch")), [], "nothing of the run is kept");
  });

  const run = async (caller, code) => {
    const out = await sandbox.run(caller, { runtime: "shell", code });
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(leftovers(), [], "no container is left after a call");
    assert.deepEqual(refusals, [], "the guard refused nothing the service asked");
    assert.equal(out.network, undefined, "the egress service made the socket");
    return out;
  };
  const lines = (out) => out.stdout.trim().split("\n");

  test("a run has no interface but loopback, and reaches a public site only through the proxy its entry set up for it", async () => {
    const port = web.address().port;
    const out = await run(A, [
      "grep -c : /proc/net/dev",
      "echo $(ls /sys/class/net)",
      `curl -sS --max-time 10 http://public.example.test:${port}/hello`,
      "echo",
      // Direct to the stand-in's address, ignoring the proxy: there is no route at all.
      `curl -sS --noproxy '*' --max-time 5 http://${PUBLIC}:${port}/ >/dev/null 2>&1 && echo direct-worked || echo direct-failed`,
      'echo "$HTTPS_PROXY $NO_PROXY"',
    ].join("\n"));
    assert.deepEqual(lines(out), ["1", "lo", "hello from the public site", "direct-failed", "http://127.0.0.1:3128 127.0.0.1,localhost,::1"]);
    assert.deepEqual(hits.web.at(-1), { url: "/hello", host: `public.example.test:${port}` });
  });

  test("a private address, a loopback address and the installation's own names are refused by the proxy, and nothing is connected", async () => {
    const before = hits.web.length;
    const port = web.address().port;
    const code = (flags, url) => `curl -s -o /dev/null -w '%{http_code}\\n' --max-time 10 ${flags} ${url} || true`;
    const through = "--noproxy '' -x http://127.0.0.1:3128";
    const out = await run(A, [
      code("", "http://private.example.test/"),
      // Through the proxy explicitly, the way a tool that ignores NO_PROXY would: the proxy's own judge says no.
      code(through, `http://127.0.0.1:${port}/`),
      code(through, "http://169.254.169.254/latest/meta-data/"),
      code("", `http://vera.example.test:${port}/`),
      code(through, `http://localhost:${port}/`),
      code("", "http://vera-api:8330/"),
      code(`-k ${through}`, "https://host.docker.internal/"),
      code("", "http://public.example.test:22/"),
    ].join("\n"));
    assert.deepEqual(lines(out).slice(0, 6), ["403", "403", "403", "403", "403", "403"]);
    assert.match(lines(out)[6], /^(403|000)$/, "a tunnel that is refused is a failed connection to curl");
    assert.equal(lines(out)[7], "403", "a port that is not 80 or 443 is refused, from the installation's address");
    assert.equal(hits.web.length, before, "no request reached the stand-in");
  });

  test("a key the sandbox holds is added to the request by the proxy, the run trusts its authority for that host, and nothing of the key is in the run", async () => {
    const port = api.address().port;
    const out = await run(A, [
      `curl -sS --max-time 10 -H 'X-Api-Key: forged' https://api-a.vera.test:${port}/v1/whoami`,
      "echo",
      `env | grep -c -F ${JSON.stringify(VALUE)} || true`,
      `grep -rl -F ${JSON.stringify(VALUE)} /work /home/sandbox /tmp 2>/dev/null | wc -l`,
      'echo "${NODE_EXTRA_CA_CERTS:+authority-trusted}"',
    ].join("\n"));
    assert.deepEqual(lines(out), ["api answered", "0", "0", "authority-trusted"], "not in its environment, its files or its temporary files");
    assert.deepEqual(hits.api.at(-1), { path: "/v1/whoami", apiKey: KEY });
    assert.ok(!out.stdout.includes(KEY) && !out.stderr.includes(KEY));
  });

  test("another person's run has its own socket and its own log, and neither the key nor the socket of the first", async () => {
    const port = api.address().port;
    const out = await run(B, [
      'echo $(ls /run/vera/egress)',
      "find / -name '*.sock' 2>/dev/null | wc -l",
      // B's sandbox holds no key, so the proxy has no authority for B to trust and the host is a plain tunnel: the request that reaches the site carries none.
      'echo "${NODE_EXTRA_CA_CERTS:-no-authority}"',
      `curl -sk --max-time 10 https://api-a.vera.test:${port}/v1/whoami`,
      "echo",
      `curl -s --max-time 10 http://public.example.test:${web.address().port}/b`,
    ].join("\n"));
    assert.deepEqual(lines(out), ["egress.sock lease.sock", "2", "no-authority", "api answered", "hello from the public site"], "its own directory holds the person's two sockets (the proxy's and the lease socket's), and the container sees no other");
    assert.deepEqual(hits.api.at(-1), { path: "/v1/whoami", apiKey: null }, "the key is A's: B's request to the same host carries none");
    const logOf = (userId) => readFileSync(join(dir, "egress-logs", `u-${userId}.log`), "utf8");
    const deniedOf = (userId) => readFileSync(join(dir, "egress-logs", `u-${userId}.deny.log`), "utf8");
    assert.match(logOf("uB"), /allow host=public\.example\.test port=\d+/);
    assert.doesNotMatch(logOf("uB") + (existsSync(join(dir, "egress-logs", "u-uB.deny.log")) ? deniedOf("uB") : ""), /private\.example\.test|vera\.example\.test/);
    assert.match(deniedOf("uA"), /deny host=private\.example\.test/);
  });

  test("an offline run has no way to any host, the person's own socket and a key included", async () => {
    const port = web.address().port;
    const before = hits.web.length + hits.api.length;
    const out = await sandbox.run(A, {
      runtime: "shell",
      offline: true,
      folder: "Vera/matter",
      code: [
        "echo $(ls /sys/class/net)",
        "ls /run/vera/egress 2>/dev/null | wc -l",
        'echo "${HTTPS_PROXY:-no-proxy} ${VERA_LEASE_TOKEN:-no-token}"',
        `curl -sS --max-time 5 http://public.example.test:${port}/ >/dev/null 2>&1 && echo worked || echo failed`,
        `curl -sS --noproxy '*' --max-time 5 http://${PUBLIC}:${port}/ >/dev/null 2>&1 && echo worked || echo failed`,
        `curl -sS -x http://127.0.0.1:3128 --max-time 5 http://public.example.test:${port}/ >/dev/null 2>&1 && echo worked || echo failed`,
      ].join("\n"),
    });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.network, "none for this run: this run is offline");
    assert.deepEqual(lines(out), ["lo", "0", "no-proxy no-token", "failed", "failed", "failed"]);
    assert.equal(hits.web.length + hits.api.length, before, "no request reached a stand-in");
    assert.deepEqual(refusals, [], "the guard refused nothing the service asked");
    const keyed = await sandbox.run(A, { runtime: "shell", code: "true", offline: true, folder: "Vera/matter", secrets: ["linear-api"] });
    assert.equal(keyed.ok, false);
    assert.match(keyed.error, /offline run leases no key/);
  });

  test("an offline run sees neither the voice's folder nor its home, and what it leaves is copied only as regular files into its own folder", async () => {
    const files = join(dir, "data", "people", "u-uA", "files", "chat");
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, "theirs.txt"), "the person's own");
    writeFileSync(join(files, "facts.csv"), "total,40");
    const out = await sandbox.run(A, {
      runtime: "shell",
      offline: true,
      folder: "Vera/2026-03-02-abcdef12",
      inputs: ["facts.csv", "not-there.csv"],
      code: [
        "find /work /home/sandbox -type f 2>/dev/null | sort",
        "cat ../theirs.txt theirs.txt 2>/dev/null; rm -rf ../theirs.txt theirs.txt 2>/dev/null",
        "echo changed > inputs/facts.csv 2>/dev/null || echo input-read-only",
        "cp inputs/facts.csv draft.md",
        "ln -s /etc/passwd passwd-link; ln -s ../.. up; mkfifo pipe",
        "chmod -R a+rwX /work 2>/dev/null; true",
      ].join("\n"),
    });
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(lines(out), ["/work/inputs/facts.csv", "input-read-only"], "only the copy it was given");
    assert.deepEqual(out.files.created, ["Vera/2026-03-02-abcdef12/draft.md"]);
    assert.deepEqual(out.files.inputsNotFound, ["not-there.csv"]);
    assert.deepEqual([...out.files.notCopied].sort(), ["passwd-link", "pipe", "up"]);
    assert.deepEqual(readdirSync(join(files, "Vera", "2026-03-02-abcdef12")), ["draft.md"]);
    assert.equal(readFileSync(join(files, "theirs.txt"), "utf8"), "the person's own");
    assert.equal(readFileSync(join(files, "facts.csv"), "utf8"), "total,40");
    assert.deepEqual(readdirSync(join(dir, "data", "scratch")), [], "the run's directory is removed");
    const outside = await sandbox.run(A, { runtime: "shell", code: "true", offline: true, folder: "../other" });
    assert.equal(outside.ok, false);
  });

  // The service and the run are one user in an installation; a test run as another user cannot open what the container shut.
  test("an offline run cannot hide what it wrote from the cap or the removal, and two inputs of one name both arrive", { skip: process.getuid() !== 1000 && "needs the test to run as the container's user, uid 1000" }, async () => {
    const files = join(dir, "data", "people", "u-uA", "files", "chat");
    mkdirSync(join(files, "a"), { recursive: true });
    mkdirSync(join(files, "b"), { recursive: true });
    writeFileSync(join(files, "a", "total.csv"), "1");
    writeFileSync(join(files, "b", "total.csv"), "2");
    const out = await sandbox.run(A, {
      runtime: "shell",
      offline: true,
      folder: "Vera/hidden",
      inputs: ["a/total.csv", "b/total.csv"],
      code: [
        "cat inputs/*total.csv",
        "echo",
        "mkdir shut && echo kept > shut/in.md && chmod 000 shut",
        "echo x > run.sh; echo y > \"$(printf 'a\\342\\200\\256fdp.md')\"",
        "chmod 300 /work",
      ].join("\n"),
    });
    assert.equal(out.ok, true, out.error);
    assert.match(out.stdout, /^(12|21)/);
    assert.deepEqual(out.files.created, ["Vera/hidden/shut/in.md"]);
    assert.deepEqual([...out.files.notCopied].sort(), ["a?fdp.md", "run.sh"]);
    assert.deepEqual(readdirSync(join(dir, "data", "scratch")), [], "a shut folder is removed with the rest");
  });
});
