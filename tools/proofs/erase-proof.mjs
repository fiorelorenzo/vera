#!/usr/bin/env node
// Erasing a person, proven on a throwaway installation in a Docker-in-Docker host: `install.sh` on the compose profile from the images of this checkout, two
// invented people (Ada and Bea) with items in every store, made through the product's own routes where a person has one. Each first takes their own export
// (Ada's cut half way by a restart of the head, then expired and asked again), which is unpacked with `unzip` and searched (`erase-proof/export-checks.mjs`).
// The operator's `veractl export` of the whole installation, and of Ada once her access ended, is taken and searched the same way.
// A project is shared and written by both, Ada's access is ended, then she is erased through the head's own route while a service is stopped, and the head and
// Settings are restarted in the middle of it. Every file, git object, database document, search document and memory bank is then searched for Ada, and Bea's is compared. Last, an undo of
// an older change is refused and the address is added again as a new person who sees nothing of before.
//
//   deploy/install/erase-proof.sh [--keep] [--log <file>] [--head-image <ref>]
//
// It needs about 12 GB of memory: it runs on a hosted runner (`.github/workflows/nightly.yml`, lane `erase`). For each store of `src/erasure/registry.mjs`
// it prints what was put in for Ada and Bea, what is left of Ada and whether Bea's is unchanged. It fails on any doubt: a store it could not fill, or whose
// filling the erasure did not count, is not proven. What cannot be proven at all is the fixed list `UNPROVEN` below, which the result names. The databases
// are searched through their own answers, not their files, which keep deleted pages. No request reaches an outside provider: Google's revocation is a double,
// Anthropic's addresses lead nowhere, and the WhatsApp session is never started.
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { createUserArgs } from "../../src/install/admin.mjs";
import { sandboxTagFor } from "../../src/install/install.mjs";
import { STORES } from "../../src/erasure/registry.mjs";
import { ACCOUNT_GRANTS, ACCOUNT_KINDS } from "../../src/tenant/capabilities.mjs";
import { DIND_IMAGE } from "./isolation-image.mjs";
import { gone, judge, keptIn, linesIn, scanTree } from "./erase-proof/checks.mjs";
import { EXPECTED, EXPORT_UNPROVEN, judgeExport } from "./erase-proof/export-checks.mjs";
import { ACCOUNTS_SCRIPT, BUDGET_SCRIPT, HEAD_SCRIPT, MEMORY_DUMP, SECRETS_SCRIPT, SEED_SCRIPT, TENANT_SCRIPT } from "./erase-proof/seed.mjs";

/** What this proof cannot show, and why: a whole store, or a `part` of one. A store not listed here that cannot be filled fails the proof. */
export const UNPROVEN = [
  { store: "code-reports", why: "a research report takes a linked repository and a model to answer, and no GitHub App can stand in here; the reader's door is asked and answers nothing, and a unit test shows the report dropped" },
  { store: "research-allowance", part: "that Bea's stays", why: "it is held in memory and no door reads it; a unit test shows hers kept" },
  { store: "linked-accounts", part: "GitHub's own revocation", why: "no GitHub App can be pointed at a double in a running installation, so the sign-in is removed here and reads not revoked; the call to GitHub is shown by unit tests" },
  { store: "linked-accounts", part: "Telegram", why: "signing a Telegram account in, which its sign-out needs, takes a code Telegram sends to a real phone" },
  { store: "linked-accounts", part: "the sign-out at WhatsApp", why: "linking takes a phone that scans a code: the session is made at the gateway and never started, so only its removal there is shown" },
];

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/vera";
const HEAD = "vera-librechat";
const ADMIN = "admin@example.test";
const { values: opts } = parseArgs({ options: { "head-image": { type: "string" }, keep: { type: "boolean", default: false }, log: { type: "string" } } });
const name = `eproof-${randomBytes(4).toString("hex")}`;
const tag = name;
const images = { services: `vera-services:${tag}`, plain: `vera-services:${tag}-plain`, head: `vera-librechat:${tag}`, sandbox: sandboxTagFor(`vera-services:${tag}`), browser: /const BROWSER_IMAGE = "([^"]+)"/.exec(readFileSync(join(REPO, "src/install/install.mjs"), "utf8"))?.[1] };
const log = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;
const started = Date.now();
const stamp = () => `${String(Math.floor((Date.now() - started) / 60_000)).padStart(2, "0")}:${String(Math.floor((Date.now() - started) / 1000) % 60).padStart(2, "0")}`;
const out = (line) => {
  process.stdout.write(`${line}\n`);
  log?.write(`${line}\n`);
};
const heading = (title) => out(`== [${stamp()}] ${title}`);
/** What went wrong and did not stop the proof: it goes on, so one run shows every failure. */
const failures = [];
const fail = (message) => {
  failures.push(message);
  out(`  FAIL: ${message}`);
};
const expect = (ok, message) => {
  if (!ok) fail(message);
  return ok;
};
async function attempt(what, fn) {
  try {
    return await fn();
  } catch (error) {
    fail(`${what}: ${String(error?.message ?? error).slice(0, 600)}`);
    return undefined;
  }
}

/** Runs a command; `must` throws on a non-zero exit, with the end of what it said. */
function run(cmd, args, { input, must = true, cwd, echo = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const chunks = { stdout: [], stderr: [] };
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", (chunk) => {
        chunks[stream].push(chunk);
        if (echo) out(String(chunk).replace(/\n$/, ""));
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout: Buffer.concat(chunks.stdout).toString("utf8"), stderr: Buffer.concat(chunks.stderr).toString("utf8") };
      if (must && result.code !== 0) reject(new Error(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(result.stderr || result.stdout).trim().split("\n").slice(-8).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}
const docker = (args, o) => run("docker", args, o);
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const after = (text, prefix, what) => {
  const line = text.split("\n").find((each) => each.startsWith(prefix));
  if (!line) throw new Error(`${what} said nothing: ${text.trim().split("\n").slice(-6).join(" | ")}`);
  return JSON.parse(line.slice(prefix.length));
};
async function until(what, fn, seconds, every = 3) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const got = await fn().catch(() => false);
    if (got) return got;
    if (Date.now() > deadline) throw new Error(`${what}: not after ${seconds} s`);
    await sleep(every * 1000);
  }
}

const envArgs = (env) => Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
/** The head's own code, asked with a script on stdin: nothing is written into the container. */
const head = (mode, env = {}) => dx(["docker", "exec", "-i", "-w", "/app/api", ...envArgs({ PROOF_MODE: mode, ...env }), HEAD, "node", "-"], { input: HEAD_SCRIPT });
/** A script inside one service's own container, so its paths are that service's. */
const inService = async (container, script, env = {}) => {
  await dx(["docker", "start", container]);
  return dx(["docker", "exec", "-i", ...envArgs(env), container, "node", "--input-type=module", "-"], { input: script });
};
/** A container of the services image with the installation's root, as the installer runs. */
const inInstall = (command, { input, env = {} } = {}) =>
  dx(["docker", "run", "--rm", "-i", "--network", "host", "--user", "1000:1000", "-v", `${ROOT}:${ROOT}`, ...envArgs({ VERA_ROOT: ROOT, HOME: `${ROOT}/admin`, ...env }), images.services, ...command], { input });
const accounts = async (step, seed) => after((await inService("vera-settings", ACCOUNTS_SCRIPT, { PROOF_STEP: step, ...(seed ? { SEED: JSON.stringify(seed) } : {}) })).stdout, "ACCOUNTS:", "the accounts");

/** One request to the head itself, as a signed-in person (`token`), a paired machine (its key as `token`) or nobody. */
const http = async (method, route, { token, body } = {}) => after((await head("http", { SEED: JSON.stringify({ method, route, token, body }) })).stdout, "ANSWER:", "the head");
async function ask(method, route, o = {}, wanted = [200, 201, 204]) {
  const answer = await http(method, route, o);
  if (!wanted.includes(answer.status)) throw new Error(`${method} ${route} answered ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`);
  return answer.body;
}
const healthy = () => until("the head answers", async () => (await dx(["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3080/health"], { must: false })).code === 0, 300);
const reported = new Set();
/** Waits for every change Settings is applying, and for the head it may have restarted; a change that could not be applied is a failure. */
async function settle(admin) {
  const jobs = await until("the settings changes are applied", async () => {
    const answer = await ask("GET", "/api/tenant/settings/jobs", { token: admin });
    return answer.jobs.every((job) => job.status !== "queued" && job.status !== "running") && answer;
  }, 600, 5);
  for (const job of jobs.jobs.filter((each) => each.status === "failed" && !reported.has(each.id))) {
    reported.add(job.id);
    // The proof's own restart of Settings cuts off what it was applying: it is applied again, as the job says to.
    if (/stopped before this finished/.test(job.message ?? "")) {
      out(`applying again what the restart of Settings cut off: ${job.summary}`);
      await ask("POST", `/api/tenant/settings/jobs/${job.id}/retry`, { token: admin, body: {} });
      return settle(admin);
    }
    const step = job.steps?.find((each) => each.status === "failed");
    // A job keeps only the end of what it printed, so the doctor is asked again, the way Settings asks it, for the rows that fail.
    let rows = "";
    if (/doctor/.test(job.message ?? "")) {
      const asked = await dx(["docker", "exec", "vera-settings", "node", "/opt/vera/src/cli/bin/veractl.mjs", "doctor", "--tenant", "vera"], { must: false });
      const failing = `${asked.stdout}\n${asked.stderr}`.split("\n").filter((line) => /: fail\b/i.test(line));
      rows = `; the doctor now (exit ${asked.code}): ${failing.join(" | ").slice(0, 1500) || "no failing row"}`;
    }
    fail(`Settings could not apply "${job.summary}": ${job.message ?? ""}${rows} ${JSON.stringify(step ?? {}).slice(-900)}`);
  }
  await healthy();
  await sleep(5000);
}

// ---- the host and the installation -------------------------------------------------------------------------------------------------------

async function host(baseImage) {
  heading("images from this checkout, and a docker:dind with no bind mount");
  const build = (args) => docker(["build", "-q", ...args], { cwd: REPO });
  await build(["-f", "deploy/install/Dockerfile", "--target", "services", "-t", images.plain, "."]);
  // The services trust a throwaway authority, so the Settings service takes the double for Google. Nothing else differs from the product's image.
  const pki = mkdtempSync(join(tmpdir(), `${name}-pki-`));
  const openssl = (args) => execFileSync("openssl", args, { cwd: pki, stdio: "pipe" });
  openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=erase-proof throwaway CA"]);
  openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=oauth2.googleapis.com"]);
  writeFileSync(join(pki, "san.cnf"), "subjectAltName=DNS:oauth2.googleapis.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "san.cnf"]);
  rmSync(join(pki, "ca.key"));
  writeFileSync(join(pki, "Dockerfile"), `FROM ${images.plain}\nUSER root\nCOPY ca.crt /usr/local/share/ca-certificates/erase-proof.crt\nENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/erase-proof.crt\nUSER 1000:1000\n`);
  await docker(["build", "-q", "-t", images.services, pki]);
  await build(["-t", images.browser, "deploy/browser-container"]);
  await build(["-t", images.sandbox, "-f", "deploy/sandbox/Dockerfile", "."]);
  await docker(["tag", baseImage, images.head]);
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "13g", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE]);
  await until("the host's engine answers", async () => (await dx(["docker", "info"], { must: false })).code === 0, 90, 1);
  for (const image of [images.services, images.head, images.browser, images.sandbox]) {
    await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", image, name]);
    // Each is held by the host now: this machine's disk is small.
    await docker(["image", "rm", "-f", image], { must: false });
  }
  await dx(["mkdir", "-p", "/root/proof/stub", "/root/secrets"]);
  for (const file of ["server.key", "server.crt"]) await docker(["cp", join(pki, file), `${name}:/root/proof/stub/${file}`]);
  await docker(["cp", join(REPO, "tools/proofs/erase-proof/stub-google.mjs"), `${name}:/root/proof/stub/stub.mjs`]);
  rmSync(pki, { recursive: true, force: true });
  // Google's revocation is the double; the model provider of the plans is nowhere.
  await dx(["sh", "-c", "printf '127.0.0.4 oauth2.googleapis.com\\n127.0.0.3 api.anthropic.com console.anthropic.com platform.claude.com claude.ai\\n' >> /etc/hosts"]);
  await dx(["docker", "run", "-d", "--name", "proof-google", "--network", "host", "--user", "0:0", "-v", "/root/proof/stub:/stub", images.services, "node", "/stub/stub.mjs"]);
}

async function install(people) {
  heading("install.sh from zero, every part the proof fills switched on");
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`]);
  await dx(["sh", "-c", "cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n` });
  await dx(["sh", "-c", "cat > /root/secrets/anthropic-key"], { input: `key-${randomBytes(9).toString("hex")}\n` });
  const args = ["sh", "/root/install.sh", "--version", tag, "--head-image", images.head, "--root", ROOT, "--id", "vera", "--domain", "proof.example.test", "--ingress", "none", "--features", "full",
    "--anthropic-base-url", "http://127.0.0.1:4410", "--anthropic-api-key-file", "/root/secrets/anthropic-key", "--admin-email", ADMIN, "--admin-password-file", "/root/secrets/admin-password", "--browser-host", "example.com", "--yes"];
  await dx([...args, "--skip-up"]);
  await inInstall(["node", "--input-type=module", "-"], { input: TENANT_SCRIPT, env: { SEED: JSON.stringify(people) } });
  const ran = await dx(args, { must: false, echo: true });
  // It ends with `doctor`: the installation is used even when a row of it fails, and the failure is reported.
  expect(ran.code === 0, `install.sh exited ${ran.code}: ${(ran.stdout + ran.stderr).split("\n").filter((line) => /fail/i.test(line)).slice(-6).join(" | ")}`);
  await healthy();
}

// ---- searching -------------------------------------------------------------------------------------------------------------------------

/** The databases' own answers as files under /root/proof/dumps, then every line of the installation, its volumes and those files that names a needle. */
async function search(needles, label) {
  await dx(["sh", "-c", "rm -rf /root/proof/dumps && mkdir -p /root/proof/dumps"]);
  const save = (file, text) => dx(["sh", "-c", `cat > /root/proof/dumps/${file}`], { input: text });
  await save("database.jsonl", (await head("dump")).stdout);
  await save("memory.jsonl", (await inService("vera-memory-gate", MEMORY_DUMP)).stdout);
  const volumes = (await dx(["docker", "volume", "ls", "--format", "{{.Name}}"])).stdout.split("\n").filter((v) => v && !/hindsight|mongo|meili/.test(v));
  // The database directories are left out: their answers are what is searched.
  const env = (await dx(["cat", `${ROOT}/admin/.local/state/vera/vera/compose.env`])).stdout;
  const data = /^VERA_DATA=(.+)$/m.exec(env)?.[1];
  if (!data?.startsWith(`${ROOT}/`)) throw new Error(`the installation's data is at ${data}, outside what is searched`);
  const hidden = ["mongo", "meilisearch"].flatMap((each) => ["--mount", `type=tmpfs,destination=${data}/${each}`]);
  await dx(["sh", "-c", "cat > /root/proof/checks.mjs"], { input: readFileSync(join(REPO, "tools/proofs/erase-proof/checks.mjs"), "utf8") });
  await dx(["docker", "run", "--rm", "--user", "0:0", "-v", `${ROOT}:${ROOT}:ro`, "-v", "/root/proof:/proof", ...hidden, ...volumes.flatMap((v) => ["-v", `${v}:/volumes/${v}:ro`]), images.services,
    "node", "/proof/checks.mjs", ...needles.flatMap((needle) => ["--needle", needle]), "--root", ROOT, "--root", "/proof/dumps", ...(volumes.length > 0 ? ["--root", "/volumes"] : []), "--out", `/proof/${label}.json`]);
  return JSON.parse((await dx(["cat", `/root/proof/${label}.json`])).stdout);
}

const commits = async () => (await inInstall(["git", "-c", "safe.directory=*", "-C", `${ROOT}/admin/.config/vera/tenants`, "rev-list", "--all"])).stdout.split("\n").filter(Boolean);
/** A JSON file of the installation, or `empty` when it is not there. */
const jsonFile = async (path, empty) => {
  const read = await dx(["cat", path], { must: false });
  return read.code === 0 ? JSON.parse(read.stdout) : empty;
};
const ALERTS = `${ROOT}/home/.local/state/vera-budget/alerts.json`;
const VAULT_KEYS = `${ROOT}/admin/.config/vera/vault-keys`;
const HOLDERS = `${VAULT_KEYS}/holders/vera.json`;
/** A person's key in the vault's record, `[id, holder]`. */
const holderOf = (record, person) => Object.entries(record.holders ?? {}).find(([, h]) => h.names?.addresses.includes(person.email) || h.names?.userIds.includes(person.id));
/** How many of these keys the ring still holds a plain copy of. */
const copiesOf = async (kids) => (await Promise.all(kids.map((kid) => dx(["test", "-e", `${VAULT_KEYS}/${kid}.key`], { must: false })))).filter((found) => found.code === 0).length;
const browserVolumes = async (profile) => (await dx(["docker", "volume", "ls", "--quiet", "--filter", `label=com.vera.browser.profile=${profile}`])).stdout.split("\n").filter(Boolean).length;
const refused = async () => (await dx(["cat", "/root/proof/stub/oauth-requests.jsonl"], { must: false })).stdout;
const revocations = async () => (await dx(["cat", "/root/proof/stub/requests.jsonl"], { must: false })).stdout.split("\n").filter(Boolean).map((line) => new URLSearchParams(JSON.parse(line).body).get("token"));

/** What the two roles hold once the administrator gave it: what they held, and every kind of account a person connects for themselves (`ACCOUNT_GRANTS`). */
const GRANTS = [...new Set(["connectors.add_supported", "secrets.write", ...ACCOUNT_KINDS.flatMap((kind) => ACCOUNT_GRANTS[kind])])];
async function roleIndex(name) {
  const text = (await inInstall(["node", "-e", `const { parse } = require('/opt/vera/node_modules/yaml'); console.log('ROLES:' + JSON.stringify(parse(require('fs').readFileSync('${ROOT}/admin/.config/vera/tenants/vera/tenant.yaml', 'utf8')).roles.map((r) => r.name)))`])).stdout;
  return after(text, "ROLES:", "the tenant file").indexOf(name);
}

// ---- a person's own export -------------------------------------------------------------------------------------------------------------

const exportState = (token) => ask("GET", "/api/user/export", { token });
const exportDir = async () => `${/^VERA_DATA=(.+)$/m.exec((await dx(["cat", `${ROOT}/admin/.local/state/vera/vera/compose.env`])).stdout)?.[1]}/exports`;
const exportFiles = async () => (await dx(["ls", "-A", await exportDir()])).stdout.split("\n").filter(Boolean);
const exportRef = async (person) => after((await head("export-ref", { SEED: JSON.stringify({ id: person.id }) })).stdout, "REF:", "the head").ref;
const ready = (who, token, seconds = 420) => until(`${who}'s export is ready`, async () => {
  const state = await exportState(token);
  if (state.state === "failed") throw new Error(`${who}'s export failed`);
  return state.state === "ready" && state;
}, seconds);

/** Every secret of the installation and of the two: what no export may hold. Values long enough that a match is no accident. */
async function secretValues(sessions, people) {
  const census = after((await inService("vera-settings", SECRETS_SCRIPT)).stdout, "SECRETS:", "the secret census");
  const env = (await dx(["cat", `${ROOT}/admin/.local/state/vera/vera/secrets.env`])).stdout.split("\n").map((line) => line.slice(line.indexOf("=") + 1).trim());
  const planted = ["an-invented-value-of-the-proof", "zzada-linked-accounts-item-token", "zzbea-linked-accounts-item-token", "sk-ant-oat01-proof-invented", "sk-ant-ort01-proof-invented", "proof-oauth-access", "proof-oauth-refresh"];
  return [...new Set([...census, ...env, ...planted, ...people.map((person) => person.password), ...Object.values(sessions).map((session) => session.token)])].filter((value) => value.length >= 12 && !/^(https?:|\/)/.test(value));
}

/** The person's archive fetched with a fresh proof, unpacked with `unzip`, on this machine. */
async function download(person, token, work) {
  const wrong = await http("POST", "/api/user/export/ticket", { token, body: { password: `${person.password}-wrong` } });
  expect(wrong.status === 403, `a wrong password got ${person.name}'s export: ${wrong.status}`);
  const proven = await http("POST", "/api/user/export/ticket", { token, body: { password: person.password } });
  if (proven.status !== 200) throw new Error(`${person.name}'s proof answered ${proven.status} ${JSON.stringify(proven.body)}`);
  const cookie = `Cookie: ${proven.cookies.find((each) => each.startsWith("vera_export="))}`;
  const url = `http://127.0.0.1:3080${proven.body.url}`;
  expect((await dx(["wget", "-q", "-O", "/dev/null", url], { must: false })).code !== 0, `${person.name}'s export opens without the cookie of the proof`);
  await dx(["wget", "-q", "--header", cookie, "-O", `/root/proof/${person.name}.zip`, url]);
  const zip = join(work, `${person.name}.zip`);
  await docker(["cp", `${name}:/root/proof/${person.name}.zip`, zip]);
  const into = join(work, person.name);
  await run("unzip", ["-q", "-o", zip, "-d", into]);
  return { fetch: ["wget", "-q", "--header", cookie, "-O", "/dev/null", url], cookie: proven.cookies.find((each) => each.startsWith("vera_export=")).slice("vera_export=".length), into };
}

/** `veractl export` as an operator runs it, and its archive unpacked on this machine. */
async function operatorExport(label, args, work) {
  // Not under /root, which the installer's user (uid 1000) may not enter.
  const dir = `/srv/operator-export-${label}`;
  await dx(["sh", "/root/install.sh", "--root", ROOT, "export", "--out", dir, ...args]);
  const made = (await dx(["ls", "-A", dir])).stdout.split("\n").filter(Boolean);
  if (made.length !== 1) throw new Error(`the ${label} export left ${made.length} files`);
  const mode = (await dx(["stat", "-c", "%a", `${dir}/${made[0]}`])).stdout.trim();
  expect(mode === "600", `the ${label} export's archive has mode ${mode}`);
  const zip = join(work, `operator-${label}.zip`);
  await docker(["cp", `${name}:${dir}/${made[0]}`, zip]);
  const into = join(work, `operator-${label}`);
  await run("unzip", ["-q", "-o", zip, "-d", into]);
  return into;
}

/** The operator's export of everybody, or of Ada once her access ended: each person in their folder, no secret anywhere. */
async function operatorExports(label, args, who, people, sessions) {
  heading(`the operator's export: ${label}`);
  const work = mkdtempSync(join(tmpdir(), `${name}-operator-`));
  try {
    const into = await operatorExport(label, args, work);
    const secrets = await secretValues(sessions, people);
    const needles = [...new Set([...secrets, ...people.flatMap((person) => [person.email, person.id]), "zzada-", "keptada-", "zzbea-", ...Object.values(EXPECTED).flat()])];
    const hits = scanTree([into], needles);
    const under = (prefix, needle) => hits.map((hit) => ({ path: hit.location.slice(into.length + 1), text: hit.text })).filter((hit) => hit.path.startsWith(prefix) && hit.text.includes(needle)).map((hit) => hit.path);
    for (const person of who) {
      const other = people.find((each) => each !== person);
      const others = person.name === "ada" ? ["zzbea-", other.email, other.id] : ["zzada-", "keptada-", other.email, other.id];
      // One whose access ended is in no role any more, so their export names none.
      const stores = label === "ended" ? STORES.filter((store) => store.id !== "roster") : STORES;
      failures.push(...judgeExport({ stores, text: (needle) => under(`people/${person.email}/`, needle), who: person.name, others, secrets }));
    }
    for (const secret of secrets) {
      const found = under("", secret);
      expect(found.length === 0, `the ${label} export holds a secret (${secret.slice(0, 4)}…) in ${found[0]}`);
    }
    const files = readdirSync(into, { recursive: true });
    const folders = readdirSync(join(into, "people"));
    for (const person of who) expect(folders.includes(person.email), `the ${label} export has no folder of ${person.name}`);
    if (who.length === 1) expect(folders.length === 1 && !files.some((file) => file.startsWith("team")), `the ${label} export holds more than ${who[0].name}: ${folders.join(", ")}`);
    else expect(["team/settings/configuration.json", "team/to-type-again.md"].every((file) => files.includes(file)), `the team's folder is not whole: ${files.filter((file) => file.startsWith("team")).slice(0, 20).join(", ")}`);
    expect(!(await exportFiles()).some((file) => file.endsWith(".work")), `the ${label} export left its work in the installation`);
    expect((await head("dump")).stdout.includes("user.data_exported"), `the ${label} export is not in the audit log`);
    out(`${label}: ${files.length} entries`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Both take their export; Ada's is cut half way by a restart of the head, expires and is asked again. Answers what to check once she is erased. */
async function exports_(people, sessions) {
  heading("each one's export: Ada's asked twice and cut half way by a restart of the head");
  const [ada, bea] = people;
  const work = mkdtempSync(join(tmpdir(), `${name}-exports-`));
  try {
    // A service that hangs keeps the preparation where the restart can cut it.
    await dx(["docker", "pause", "vera-projects"]);
    const first = await ask("POST", "/api/user/export", { token: sessions[ada.email].token, body: {} });
    const again = await ask("POST", "/api/user/export", { token: sessions[ada.email].token, body: {} });
    expect(first.requestedAt === again.requestedAt, "asking twice made two exports");
    await until("Ada's export is being prepared", async () => (await exportState(sessions[ada.email].token)).state === "preparing", 60, 2);
    await sleep(10_000);
    await dx(["docker", "restart", "-t", "1", HEAD]);
    await healthy();
    const cut = await exportState(sessions[ada.email].token);
    expect(cut.state === "preparing" || cut.state === "queued", `the cut preparation reads ${cut.state}`);
    await dx(["docker", "unpause", "vera-projects"]);
    await ready("Ada", sessions[ada.email].token);
    await ask("POST", "/api/user/export", { token: sessions[bea.email].token, body: {} });
    await ready("Bea", sessions[bea.email].token);

    heading("the downloads, unpacked and searched");
    const secrets = await secretValues(sessions, people);
    out(`${secrets.length} secret values looked for`);
    let adasDownload = [];
    for (const person of people) {
      const { fetch, cookie, into } = await download(person, sessions[person.email].token, work);
      if (person === ada) adasDownload = fetch;
      secrets.push(cookie);
      const other = person === ada ? bea : ada;
      const others = person === ada ? ["zzbea-", other.email, other.id] : ["zzada-", "keptada-", other.email, other.id];
      const needles = [...new Set([...others, ...secrets, ...(person === ada ? ["zzada-", "keptada-"] : ["zzbea-"])])];
      const hits = scanTree([into], [...new Set([...needles, ...Object.values(EXPECTED).flat()])]);
      const text = (needle) => hits.filter((hit) => hit.text.includes(needle)).map((hit) => hit.location.slice(into.length + 1));
      failures.push(...judgeExport({ stores: STORES, text, who: person.name, others, secrets }));
      const files = readdirSync(into, { recursive: true });
      expect(files.includes("index.html"), `${person.name}'s export has no index.html`);
      expect(files.some((file) => file.startsWith("chats/") && file.endsWith(".md")) && files.some((file) => file.startsWith("chats/") && file.endsWith(".json")), `${person.name}'s export has no chat as Markdown and JSON`);
      out(`${person.name}: ${files.length} entries`);
    }
    for (const [store, why] of Object.entries(EXPORT_UNPROVEN)) out(`export, not proven: ${store}: ${why}`);

    heading("Ada's export expires, and she asks again");
    const expired = await exportRef(ada);
    await head("expire", { SEED: JSON.stringify({ id: ada.id }) });
    await until("the expired archive is removed", async () => !(await exportFiles()).some((file) => file.startsWith(expired)), 90);
    expect((await exportState(sessions[ada.email].token)).state === "expired", "the expired export does not read so");
    expect((await dx(adasDownload, { must: false })).code !== 0, "an expired export still opens with its proof");
    await ask("POST", "/api/user/export", { token: sessions[ada.email].token, body: {} });
    await ready("Ada", sessions[ada.email].token);
    return { ada: await exportRef(ada), bea: await exportRef(bea), files: await exportFiles() };
  } finally {
    await dx(["docker", "unpause", "vera-projects"], { must: false });
    rmSync(work, { recursive: true, force: true });
  }
}

// ---- what each person does themselves --------------------------------------------------------------------------------------------------

/** What a person does with their own session, through the routes the product gives them. Each part is tried on its own. */
async function ownActions(person, sessions) {
  const token = sessions[person.email].token;
  const admin = sessions[ADMIN].token;
  const mine = person.name === "ada" ? "zzada-" : "zzbea-";
  await attempt(`${person.name}'s browser`, async () => {
    await ask("POST", "/api/tenant/settings/browsers", { token, body: { name: `${person.name}-browsing`, purpose: "the proof's" } });
    const expiry = Math.floor(Date.now() / 1000) + 86400;
    const text = `# Netscape HTTP Cookie File\n.${mine}browsers-item.example.com\tTRUE\t/\tTRUE\t${expiry}\tsid\tinvented\n`;
    const done = await ask("POST", `/api/tenant/settings/browsers/${person.name}-browsing/cookies`, { token, body: { text } });
    expect(done.landed > 0, `${person.name}'s cookie did not land in their browser: ${JSON.stringify(done)}`);
  });
  await attempt(`${person.name}'s paired machine and its key`, async () => {
    const { ticket } = await ask("POST", "/api/machines/tickets", { token, body: { name: `proof machine of ${person.name}` } });
    const asked = await ask("POST", "/api/machines/remote/pair", { body: { ticket, hostname: `host-${person.name}`, os: "linux", agents: [] } });
    const { requests } = await ask("GET", "/api/machines/requests", { token });
    await ask("POST", `/api/machines/requests/${requests[0].id}/approve`, { token });
    const { key } = await ask("POST", "/api/machines/remote/pair/poll", { body: { pollToken: asked.pollToken } });
    await ask("PUT", `/api/machines/remote/secrets/proof-key-${person.name}`, { token: key, body: { value: "an-invented-value-of-the-proof" } });
    await settle(admin);
    const leased = await ask("POST", `/api/machines/remote/secrets/proof-key-${person.name}/lease`, { token: key, body: { ttlSec: 3600 } });
    expect(Boolean(leased.lease?.id), `${person.name}'s key was not lent`);
  });
  await attempt(`${person.name}'s WhatsApp account`, async () => {
    await ask("POST", "/api/tenant/settings/linked-accounts/accounts", { token, body: { kind: "whatsapp" } });
    await settle(admin);
  });
}

async function proof() {
  const emails = ["ada@example.test", "bea@example.test"];
  const invited = emails.map((email) => ({ name: email.split("@")[0], email }));
  await host(opts["head-image"] ?? defaultBaseImage());
  await install(invited);

  heading("Ada and Bea: accounts, and their items");
  for (const person of invited) {
    const args = createUserArgs({ container: HEAD, email: person.email, name: person.name }).slice(3);
    person.password = `proof-${randomBytes(12).toString("hex")}`;
    await dx(["docker", "exec", "-i", HEAD, ...args], { input: `${person.password}\n` });
  }
  const sessions = after((await head("mint", { PROOF_EMAILS: [ADMIN, ...emails].join(",") })).stdout, "MINT:", "the head");
  const admin = sessions[ADMIN].token;
  const people = invited.map((person) => ({ ...person, id: sessions[person.email].userId }));
  const [ada, bea] = people;
  const seeded = {};

  await attempt("the head's stores", async () => {
    const inHead = after((await head("seed", { SEED: JSON.stringify({ people }) })).stdout, "SEEDED:", "the head");
    Object.assign(seeded, inHead.stores);
    for (const person of people) person.projects = inHead.projects[person.name];
  });
  const kinds = { pages: "vera-pages", watch: "vera-watch", code: "vera-code", gates: "vera-escalation", projects: "vera-projects", skills: "vera-skills", workspace: "vera-workspace", artifacts: "vera-artifacts", memory: "vera-memory-gate", plans: "vera-planning" };
  const stored = { pages: ["pages"], watch: ["watches"], code: ["delegated-work"], gates: ["questions"], projects: ["projects"], skills: ["skills"], workspace: ["files", "sandbox-logs", "scheduled-notices"], artifacts: ["artifacts"], memory: ["memory"], plans: ["plans"] };
  for (const [kind, container] of Object.entries(kinds)) {
    try {
      Object.assign(seeded, after((await inService(container, SEED_SCRIPT, { SEED: JSON.stringify({ kind, people }) })).stdout, "SEEDED:", container));
    } catch (error) {
      for (const store of stored[kind]) seeded[store] = { unfilled: `${container}: ${error.message.slice(0, 300)}` };
    }
  }
  await dx(["docker", "restart", ...Object.values(kinds).filter((container) => container !== "vera-memory-gate")], { must: false });
  await healthy();

  heading("what Bea and Ada do themselves: a browser with a login, a paired machine with a key, a WhatsApp account");
  heading("their own accounts take a permission, which the administrator gives");
  await attempt("connecting without the permission", async () => {
    for (const person of [ada, bea]) {
      const refused = await http("POST", "/api/machines/tickets", { token: sessions[person.email].token, body: { name: `proof machine of ${person.name}` } });
      expect(refused.status === 403 && refused.body.code === "ACCOUNT_NOT_ALLOWED", `${person.name} without the permission got ${refused.status} ${JSON.stringify(refused.body)}`);
    }
  });
  await attempt("giving the permissions", async () => {
    for (const role of ["proof-staff", "zzbea-roster-item"]) {
      await ask("POST", "/api/tenant/settings/changes", { token: admin, body: { ops: [{ op: "set", path: ["roles", await roleIndex(role), "grants"], value: GRANTS }], note: "the proof lets its members connect their own accounts" } });
      await settle(admin);
    }
  });
  for (const person of [bea, ada]) await ownActions(person, sessions);
  heading("their accounts at the providers");
  const haveSessions = await attempt("the WhatsApp sessions", () => accounts("sessions"));
  const havePlans = await attempt("the plans and Google accounts", () => accounts("plans", people));
  heading("the usage guard's run");
  await attempt("the usage guard", () => inService("vera-budget-guard", BUDGET_SCRIPT));

  const exported = await attempt("the exports", () => exports_(people, sessions));
  await attempt("the operator's export of the installation", () => operatorExports("installation", [], people, people, sessions));

  // A change that takes Ada out of her role, made before the erasure: undoing it after would give her access back.
  const removal = await attempt("the change to undo later", async () => {
    const index = await roleIndex("proof-staff");
    const changed = await ask("POST", "/api/tenant/settings/changes", { token: admin, body: { ops: [{ op: "set", path: ["roles", index, "members"], value: [] }], note: "the proof takes a member out" } });
    await settle(admin);
    return { commit: changed.commit, index };
  });

  heading("Ada's access ends");
  await attempt("ending Ada's access", async () => {
    await ask("POST", "/api/tenant/people/end-access", { token: admin, body: { email: ada.email } });
    await settle(admin);
    expect((await http("GET", "/api/user", { token: sessions[ada.email].token })).status === 401, "Ada's session still opens after her access ended");
  });

  await attempt("the operator's export of an ended person", () => operatorExports("ended", ["--person", ada.email], [ada], people, sessions));

  // Ending her access already removed her push subscription: one written after it is what the erasure itself has to take.
  await attempt("a push subscription left behind", () => head("leftover", { SEED: JSON.stringify({ id: ada.id }) }));

  heading("the search, before");
  const needles = [ada.id, ada.email, bea.email, "zzada-", "keptada-", "zzbea-"];
  const before = await search(needles, "before");
  const commitsBefore = await commits();
  const alertsBefore = await jsonFile(ALERTS, {});
  const holdersBefore = await jsonFile(HOLDERS, {});
  const [adasHolder, beasHolder] = [ada, bea].map((person) => holderOf(holdersBefore, person));
  const adasKeys = Object.keys(adasHolder?.[1].keys ?? {});
  const copiesBefore = await copiesOf(adasKeys);
  const holdingsBefore = await attempt("what the gateway and the proxy hold", () => accounts("list"));
  const volumesBefore = { ada: await browserVolumes("ada-browsing"), bea: await browserVolumes("bea-browsing") };

  heading("erasing Ada: the projects service stopped, the head and Settings restarted in the middle");
  // Held in memory: put in last, so no restart drops it before the erasure asks.
  await attempt("the research allowance", async () => {
    const { identities } = after((await inService("vera-settings", SEED_SCRIPT, { SEED: JSON.stringify({ kind: "identities", people }) })).stdout, "SEEDED:", "vera-settings");
    const signed = people.map((person, index) => ({ ...person, identity: identities[index] }));
    Object.assign(seeded, after((await inService("vera-websearch", SEED_SCRIPT, { SEED: JSON.stringify({ kind: "allowance", people: signed }) })).stdout, "SEEDED:", "vera-websearch"));
  });
  await dx(["docker", "stop", "vera-activator"], { must: false });
  await dx(["docker", "stop", "vera-projects"]);
  await dx(["touch", "/root/proof/stub/hold"]);
  // The request is cut off by the restart of the head; the job is in the database.
  const asked = http("POST", "/api/tenant/people/erase", { token: admin, body: { email: ada.email, confirm: ada.email } }).catch((error) => ({ status: 0, body: String(error.message) }));
  let midway = false;
  await attempt("reaching the middle of the erasure", async () => {
    await until("Settings asks Google to revoke Ada's token", async () => (await revocations()).length > 0, 240, 2);
    midway = true;
    await dx(["docker", "restart", "-t", "1", HEAD, "vera-settings"]);
  });
  await dx(["rm", "-f", "/root/proof/stub/hold"]);
  expect(midway, "the head and Settings were not restarted in the middle of the erasure");
  const first = await asked;
  out(`the request was answered ${first.status}${first.status === 200 ? `: ${first.body.erasure?.state}` : " (cut off)"}`);
  await healthy();
  const jobs = async () => (await ask("GET", "/api/tenant/people/erasures", { token: admin })).erasures;
  let record = (await attempt("the erasure's record after the restart", async () => (await jobs())[0])) ?? first.body?.erasure;
  if (!record) throw new Error(`no erasure was started: ${first.status} ${JSON.stringify(first.body).slice(0, 300)}`);
  const { ref, person: opaque } = record;
  const view = (r) => r.stores.map((s) => `${s.id}:${s.state}${s.detail ? `(${s.detail})` : ""}`).join(" ");
  out(`after the restart: ${record.state}; ${view(record)}`);
  expect(record.state !== "done" && record.stores.some((s) => s.id === "projects" && s.state !== "done"), "the stopped service did not make the erasure wait");

  await attempt("adding the address while it waits", async () => {
    const invite = await http("POST", "/api/tenant/invites", { token: admin, body: { email: ada.email, kind: "invite" } });
    expect(invite.status === 409 && invite.body.code === "erasing", `an invite of the address being erased answered ${invite.status} ${JSON.stringify(invite.body)}`);
    const written = await http("POST", "/api/tenant/settings/changes", { token: admin, body: { ops: [{ op: "set", path: ["roles", removal?.index ?? 0, "members"], value: [ada.email] }] } });
    expect(written.status === 409 && written.body.code === "erasing", `a settings change naming the address answered ${written.status} ${JSON.stringify(written.body)}`);
  });

  const retry = async () => (await http("POST", `/api/tenant/people/erasures/${ref}/retry`, { token: admin })).body?.erasure;
  const settled = (s) => ["done", "nothing", "kept"].includes(s.state);
  /** Asks again until `enough` says so: the run that was cut off holds its lease for two minutes. */
  async function retries(what, enough, rounds) {
    for (let i = 0; i < rounds; i += 1) {
      record = (await retry().catch(() => undefined)) ?? record;
      if (enough(record)) return true;
      await sleep(15_000);
    }
    out(`${what}: ${record.state}; ${view(record)}`);
    return false;
  }
  await attempt("everything but the stopped service and what waits for it", async () => {
    const settingsStores = STORES.filter((s) => s.by === "settings").map((s) => s.id);
    expect(await retries("with projects stopped", (r) => r.stores.filter((s) => settingsStores.includes(s.id)).every(settled), 24), "Settings did not finish its part while projects was stopped");
    // A change Settings applies brings every service of the installation up, a stopped one too: done is then right, the service was asked and answered.
    const service = (await dx(["docker", "inspect", "--format", "{{.State.Running}} {{.State.StartedAt}}", "vera-projects"])).stdout.trim();
    if (service.startsWith("true")) {
      const changes = (await ask("GET", "/api/tenant/settings/jobs", { token: admin })).jobs.map((job) => `${job.summary} (${job.status}, ${job.createdAt} to ${job.finishedAt ?? "now"})`);
      out(`the projects service was started again at ${service.slice(5)}, record ${record.state}; the changes Settings applied: ${changes.slice(0, 6).join("; ")}`);
    } else expect(record.state !== "done", "the erasure said it was done with the projects service stopped");
  });
  await dx(["docker", "start", "vera-projects", "vera-activator"], { must: false });
  await sleep(10_000);
  await attempt("finishing", () => retries("after the service is back", (r) => r.state === "done", 24));
  expect(record.state === "done", `the erasure did not finish: ${record.stores.filter((s) => !settled(s)).map((s) => `${s.id} ${s.state} (${s.detail ?? ""})`).join(", ")}`);
  out(`the record: ${record.state}; ${view(record)}`);
  await settle(admin);
  // The usage guard's next run, and a round of the routine notifier: each drops what it keeps of a gone account.
  await attempt("the usage guard after", () => inService("vera-budget-guard", BUDGET_SCRIPT));
  await sleep(90_000);

  heading("the search, after");
  const afterwards = await search([...needles, opaque], "after");
  const commitsAfter = new Set(await commits());
  const alertsAfter = await jsonFile(ALERTS, {});
  const holdersAfter = await jsonFile(HOLDERS, {});
  const copiesAfter = await copiesOf(adasKeys);
  const holdingsAfter = await attempt("what the gateway and the proxy hold after", () => accounts("list"));
  const volumesAfter = { ada: await browserVolumes("ada-browsing"), bea: await browserVolumes("bea-browsing") };
  const revoked = await revocations();

  // ---- what no marker shows ------------------------------------------------------------------------------------------------------------
  const check = (ok, what) => ({ ok: Boolean(ok), what });
  const adding = (store, more) => {
    const was = seeded[store] ?? {};
    seeded[store] = { ...was, ...more, checks: [...(was.checks ?? []), ...(more.checks ?? [])] };
  };
  seeded.connectors ??= { gone: true, bea: true };
  adding("browsers", { gone: true, bea: true, checks: [check(volumesBefore.ada > 0 && volumesBefore.bea > 0, "a browser profile has no volume before the erasure"), check(volumesAfter.ada === 0, "Ada's browser profile volumes are still there"), check(volumesAfter.bea === volumesBefore.bea, "Bea's browser profile volumes changed")] });
  if (havePlans && haveSessions) {
    adding("linked-accounts", { gone: true, stays: true, bea: true, checks: [
      check(holdingsBefore?.sessions.includes("ada") && holdingsBefore?.sessions.includes("bea"), "the gateway held no session for one of them before"),
      check(holdingsAfter && !holdingsAfter.sessions.includes("ada"), "Ada's WhatsApp session is still at the gateway"),
      check(holdingsAfter?.sessions.includes("bea"), "Bea's WhatsApp session is gone"),
      check(holdingsAfter && !holdingsAfter.plans.some((p) => p.note.includes(ada.email)), "a plan still names Ada"),
      check(revoked.includes("zzada-linked-accounts-item-token"), "Google was not asked to revoke Ada's token"),
      check(!revoked.includes("zzbea-linked-accounts-item-token"), "Google was asked to revoke Bea's token"),
      check(linesIn(before, /database\.jsonl$/, "proof-link-ada").length === 1, "Ada's repository link was not there before"),
      check(linesIn(afterwards, /database\.jsonl$/, "proof-link-ada").every((hit) => hit.text.includes(opaque) && hit.text.includes("paused")) && linesIn(afterwards, /database\.jsonl$/, "proof-link-ada").length === 1, "Ada's repository link is not paused under the opaque id"),
      check(record.stores.find((each) => each.id === "linked-accounts")?.detail === "not_revoked", "a GitHub sign-in nothing could take back does not read so"),
    ] });
  } else seeded["linked-accounts"] = { unfilled: "the accounts at the providers could not be made" };
  const spendKey = (person) => `spend|${person.id}|budget`;
  if (alertsBefore[spendKey(ada)] && alertsBefore[spendKey(bea)]) {
    seeded["usage-alerts"] = { beaChecked: true, checks: [check(!alertsAfter[spendKey(ada)], "the alert sent about Ada's spend is still kept"), check(JSON.stringify(alertsAfter[spendKey(bea)]) === JSON.stringify(alertsBefore[spendKey(bea)]), "the alert sent about Bea's spend changed")] };
  } else seeded["usage-alerts"] = { unfilled: "the usage guard kept no alert about their spend" };
  const sealedChecks = (where, what, { pseudonym = true } = {}) => [
    check(linesIn(before, where, ada.email).length + linesIn(before, where, ada.id).length > 0, `${what} held nothing of Ada before`),
    check(linesIn(afterwards, where, ada.email).length + linesIn(afterwards, where, ada.id).length === 0, `${what} still names Ada`),
    ...(pseudonym ? [check(linesIn(afterwards, where, opaque).length > 0, `${what} does not name her by the opaque id`)] : []),
    check(keptIn(before, afterwards, where, bea.email) || keptIn(before, afterwards, where, bea.id), `what ${what} holds of Bea is not as it was`),
  ];
  seeded.records = { beaChecked: true, checks: [
    ...sealedChecks(/\/settings\/audit\.jsonl$/, "the Settings audit trail"),
    ...sealedChecks(/\/broker\/audit\.jsonl$/, "the secrets broker's audit chain"),
    ...sealedChecks(/\/broker\/leases\.json$/, "the secrets broker's ledger", { pseudonym: false }),
  ] };
  const auditRows = (hits, needle) => hits.filter((hit) => hit.location.endsWith("database.jsonl") && hit.text.startsWith("auditlogs ") && hit.text.includes(needle));
  seeded["head-audit"] = { bea: true, checks: [
    check(auditRows(before, ada.id).length > 0, "the head's audit log held nothing of Ada before"),
    check(auditRows(afterwards, ada.id).length === 0 && auditRows(afterwards, ada.email).length === 0, "the head's audit log still names Ada"),
    check(auditRows(afterwards, opaque).length > 0, "the head's audit log does not name her by the opaque id"),
  ] };
  // Their own secrets' keys: hers destroyed, with no name left beside it and no copy in the ring, Bea's as it was.
  const [, adasAfter] = (adasHolder && Object.entries(holdersAfter.holders ?? {}).find(([id]) => id === adasHolder[0])) ?? [];
  seeded["sealing-keys"] = { beaChecked: true, checks: [
    check(adasKeys.length > 0 && copiesBefore === adasKeys.length, "Ada had no key of her own before the erasure"),
    check(adasAfter?.destroyed && !adasAfter.names && !adasAfter.keys, "Ada's key is not destroyed, or its record still names her"),
    check(copiesAfter === 0, "a plain copy of Ada's key is still in the ring"),
    check(beasHolder && JSON.stringify(holdersAfter.holders?.[beasHolder[0]]) === JSON.stringify(beasHolder[1]), "Bea's key is not as it was"),
  ] };
  const tenantFile = /\/vera\/tenants\/vera\/tenant\.yaml$/;
  // Bea's roster is her entries in the tenant file: what jobs and the doctor print about her role afterwards is no part of it.
  const entries = (hits, needle) => JSON.stringify(linesIn(hits, tenantFile, needle).map((hit) => hit.text).sort());
  // A project unshared by the old way, which only Bea's page says was ever shared, passes on with what she wrote.
  const unshared = [
    check(linesIn(afterwards, /./, "keptada-projects-unshared").length > 0, "the project Bea wrote in after it was unshared was destroyed"),
    check(linesIn(afterwards, /./, "-in-the-unshared-one").length > 0, "what Bea wrote in the unshared project is gone"),
    check(linesIn(afterwards, /database\.jsonl$/, "keptada-shared-projects-unshared").length > 0, "the record of the unshared project is gone"),
  ];
  seeded["shared-projects"] = { ...seeded["shared-projects"], checks: unshared };
  // The provider that answers no: asked, and the record says the access stands.
  const account = record.stores.find((each) => each.id === "account");
  seeded.account = { ...seeded.account, checks: [
    check((await refused()).includes("proof-oauth-refresh"), "the connector's provider was not asked to revoke Ada's token"),
    check(account?.detail === "not_revoked", `a refused revocation reads ${account?.state} ${account?.detail ?? ""}`),
  ] };
  seeded.roster = { beaChecked: true, checks: [
    check(linesIn(before, tenantFile, ada.email).length > 0, "the tenant file held no entry of Ada before"),
    check(linesIn(afterwards, tenantFile, ada.email).length === 0, "the tenant file still names Ada"),
    ...[bea.email, "zzbea-roster-"].map((needle) => check(linesIn(before, tenantFile, needle).length > 0 && entries(before, needle) === entries(afterwards, needle), `the tenant file's lines naming ${needle} are not as they were`)),
  ] };
  seeded["config-history"] = { bea: true };
  // The export each had waiting when Ada was erased: hers goes with her, Bea's stays.
  if (exported) {
    const files = await exportFiles();
    seeded["data-export"] = { beaChecked: true, checks: [
      check(exported.files.includes(`${exported.ada}.zip`) && exported.files.includes(`${exported.bea}.zip`), "one of them had no export waiting before"),
      check(!files.some((file) => file.startsWith(exported.ada)), "Ada's export is still on disk"),
      check(files.includes(`${exported.bea}.zip`), "Bea's export is gone"),
    ] };
  } else seeded["data-export"] = { unfilled: "the exports could not be made" };
  expect(before.some((hit) => hit.text.includes(gone("chats"))), "the search found nothing before the erasure: it proves nothing after it");

  const verdict = judge({ stores: STORES, seeded, unproven: UNPROVEN, before, after: afterwards, record: record.stores, ids: [ada.id, ada.email], lostCommits: commitsBefore.filter((c) => !commitsAfter.has(c)) });
  failures.push(...verdict.failures);

  heading("an undo of the change made before the erasure");
  await attempt("the undo", async () => {
    if (!removal) throw new Error("there is no change to undo");
    const undone = await http("POST", "/api/tenant/settings/undo", { token: admin, body: { commit: removal.commit } });
    expect(undone.status === 409 && undone.body.code === "erased", `undoing it answered ${undone.status} ${JSON.stringify(undone.body)}`);
  });

  heading("the address added again: a new person");
  await attempt("adding the address again", async () => {
    if (record.state !== "done") throw new Error("the erasure is not over, so the address is still held");
    await ask("POST", "/api/tenant/settings/changes", { token: admin, body: { ops: [{ op: "set", path: ["roles", removal.index, "members"], value: [ada.email] }], note: "the proof adds a member" } });
    await settle(admin);
    const { link } = await ask("POST", "/api/tenant/invites", { token: admin, body: { email: ada.email, kind: "invite" } });
    await ask("POST", "/api/tenant/invites/redeem", { body: { token: link.split("#")[1], password: `proof-${randomBytes(12).toString("hex")}` } });
    const again = after((await head("mint", { PROOF_EMAILS: ada.email })).stdout, "MINT:", "the head")[ada.email];
    expect(again.userId !== ada.id, "the address came back with the erased account's id");
    const lists = { "/api/convos": "conversations", "/api/files": null, "/api/projects": "projects", "/api/presets": null, "/api/machines": "machines", "/api/tenant/settings/connections/browsers": "profiles", "/api/tenant/settings/connections": null, "/api/memories": "memories" };
    for (const [route, field] of Object.entries(lists)) {
      const answer = await http("GET", route, { token: again.token });
      const text = JSON.stringify(answer.body);
      // The head's own memories are closed to a role without the permission. Read from the role itself: then nothing of anybody is shown there, and what
      // the new account id holds anywhere is what the search above has already answered.
      if (answer.status === 403 && route === "/api/memories") {
        const { role } = await ask("GET", "/api/user", { token: again.token });
        const { permissions } = await ask("GET", `/api/roles/${encodeURIComponent(role)}`, { token: again.token });
        if (expect(!(permissions?.MEMORIES?.USE && permissions?.MEMORIES?.READ), `the new person's role ${role} may read memories, yet ${route} answered 403`)) out(`${route} is closed to the role ${role}, which may not read memories`);
        continue;
      }
      if (!expect(answer.status === 200, `the new person's ${route} answered ${answer.status} ${text.slice(0, 200)}`)) continue;
      const list = field ? answer.body[field] : Array.isArray(answer.body) ? answer.body : [];
      expect((list ?? []).length === 0, `the new person sees ${list?.length} item(s) at ${route}: ${text.slice(0, 300)}`);
      expect(![ada.id, "zzada-", "keptada-"].some((needle) => text.includes(needle)), `the new person's ${route} shows something of before: ${text.slice(0, 300)}`);
    }
    out("the new person sees nothing of before");
  });

  heading("per store");
  for (const line of verdict.lines) out(line);
  out("not proven, and why:");
  for (const line of verdict.unproven) out(`  ${line}`);
  return verdict.unproven;
}

let unproven = [];
try {
  unproven = await proof();
} catch (error) {
  fail(error.message);
} finally {
  if (failures.length > 0) {
    await attempt("the containers' last words", async () => {
      const ids = (await dx(["docker", "ps", "-a", "--format", "{{.Names}}"])).stdout.split("\n").filter(Boolean);
      for (const container of ids) {
        const logs = await dx(["docker", "logs", "--tail", "40", container], { must: false });
        log?.write(`---- ${container}\n${logs.stdout}${logs.stderr}\n`);
      }
    });
  }
  if (opts.keep) out(`--keep: remove the host with docker rm -fv ${name}`);
  else {
    await docker(["rm", "-fv", name], { must: false });
    await docker(["image", "rm", "-f", ...Object.values(images)], { must: false });
  }
}
out(failures.length === 0 ? `erase proof: passed; not proven: ${unproven.join(" | ")}` : `erase proof: FAILED (${failures.length})\n  ${failures.join("\n  ")}`);
log?.end();
process.exitCode = failures.length === 0 ? 0 : 1;
