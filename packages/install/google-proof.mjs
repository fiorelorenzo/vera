#!/usr/bin/env node
// LOR-800: the Google wizard's server side, proven in a Docker-in-Docker host: a Google account is added from the connector catalog with no edit of the tenant file (the client file, the change,
// the job that recreates the `gws-accounts` container), signed in through Google's consent page and the address the person's browser ended on, checked as the person, and the secrets of the
// sign-in appear nowhere they should not. The real Google Workspace server (workspace-mcp 1.28.0) runs; only Google itself is a double.
//
//   deploy/install/google-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// What is the product and what is not:
//
//   the product    the services image built from this checkout, `install.sh` (the compose profile, `harness: container`), the Settings service and its routes (the catalog, the client file, the
//                  changes, the jobs, the sign-ins), the `gws-accounts` container (the image `compose.yml` pins, `packages/gws`: its supervisor and its guard), the head (the fork's image: its
//                  check route), the vault, the render, the roles of the tenant file
//   the doubles    a stand-in for Google (`google-proof/stub-google.mjs`) that answers for accounts.google.com, oauth2.googleapis.com and www.googleapis.com: strict about the client, the secret,
//                  the code and the PKCE S256 verifier. A throwaway CA made by this run signs its certificate, the dind's hosts file names the three Google hosts as the stand-in, and the
//                  `gws-accounts` container is made to trust the CA by the PROOF'S OWN LAYER on the dind's copy of compose.yml (three environment variables and a bundle of certifi plus the CA:
//                  the container runs on the host network and compose.yml fixes its environment). A real install needs none of it: its sign-in reaches the real Google.
//                  The person's browser is the proof's driver: it opens the link at the stand-in, reads the redirect to `http://localhost:<port>/oauth2callback` and pastes that address. The
//                  SCREEN path (a browser harness whose tab keeps the address, read by the service) is NOT in this proof: a real Chrome in the browser container cannot reach the stand-in through
//                  its egress rules. The tab-reading relay is proved by unit tests (`packages/settings/google-accounts.test.mjs`).
//                  The head is the base image of main, not the fork's new wizard: the proof does not exercise the UI, and the head proxy's new routes are not in that image, so the Settings
//                  routes are called directly with the bearer and the signed identity (as the head does). The worker image is the services image under another tag: no coding agent runs.
//   in the dind    no egress policy: this is not the isolation proof. The dind has no bind mount, and is removed with everything it made. Memory (Hindsight) is off
//
// In order: 1 images and CA  2 the dind, the images streamed in (the real Google Workspace image too)  3 the stand-in for Google, its names in the dind's hosts  4 `install.sh` (standard preset, trimmed to
// dispatch and Settings: no memory) on the compose profile, with one Google account added the old way; the proof's layer on the dind's copy of compose.yml  5 the steps
// (`google-proof/steps.mjs`, inside the installation) with the stand-in's log read after each  6 where the secrets are, and where they are not (`google-proof/evidence.mjs`).
//
// Phases (--only), in this order; each depends on the ones before it that it names:
//   doors      (2) the supporter and the custom person are refused the client file, the sign-in and the addition (403 naming the capability); nothing is saved
//   wizard     (3) the wizard's run as the keyholder: state, catalog, client file, the change, the job, the container recreated, both accounts healthy, the sign-in and the pasted address (needs: install)
//   check      (4) the head's check route as the person, `list_calendars` and the stand-in's calendars, the first account, the guard refusing the other address, `assistant doctor` (needs: wizard)
//   negatives  (5) a second sign-in while another is open, the wrong account, a refused consent, an address that is not the flow's (needs: wizard)
//   evidence   (6) the client secret, the authorization code, the PKCE verifier and state and the tokens are in no `docker inspect`, container log, audit entry, job record, history commit, answer or
//              file but the ones the design puts them in (needs: negatives)
//
// Options:
//   --head-image <ref>   the head's base image (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --tag <tag>          the tag of the product images this run builds (default: gp-<run id>)
//   --reuse-images       the services image for --tag is already here: do not build it (and do not remove it)
//   --keep               leave the dind running at the end (it is named in the last line); remove it with `docker rm -fv <name>`
//   --attach <name>      carry on in a dind a previous run left with --keep (it is installed, with the stand-in running): needs --tag, --reuse-images and --only. For iterating on a step; not a proof
//   --only <phases>      comma-separated: doors,wizard,check,negatives,evidence (default all, in this order; the phases depend on the ones before them)
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { GWS_IMAGE } from "@assistant/core/hosted-servers.mjs";
import { createUserArgs } from "./admin.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";
import { BUNDLE_DIR, CA_DIR, FIRST, GWS_CONTAINER, REFUSER, SECOND, STRANGER } from "./google-proof/steps.mjs";
import { makeClients } from "./google-proof/clients.mjs";
import { GOOGLE_NAMES } from "./google-proof/stub-google.mjs";
import { PEOPLE } from "./google-proof/tenant-edit.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/assistant";
const TENANT = "assistant";
const ALL_PHASES = ["doors", "wizard", "check", "negatives", "evidence"];
/** The longest a proof may take before it is cut off and cleaned up (one install, one apply, a head restart). */
const WATCHDOG_MIN = 90;
const HEAD = "assistant-librechat";
const STUB = "google-stub";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
  const header = lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({
  options: {
    "head-image": { type: "string" },
    tag: { type: "string" },
    "reuse-images": { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    attach: { type: "string" },
    only: { type: "string" },
    log: { type: "string" },
  },
});

const runId = randomBytes(4).toString("hex");
const name = opts.attach ?? `gproof-${runId}`;
const tag = opts.tag ?? `gp-${runId}`;
const phases = opts.only ? opts.only.split(",").map((s) => s.trim()) : ALL_PHASES;
for (const p of phases) if (!ALL_PHASES.includes(p)) throw new Error(`--only: unknown phase ${p} (have ${ALL_PHASES.join(", ")})`);
const started = Date.now();
const logFile = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;

const stamp = () => {
  const s = Math.round((Date.now() - started) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
function out(line) {
  const text = `[${stamp()}] ${line}`;
  process.stdout.write(`${text}\n`);
  logFile?.write(`${text}\n`);
}
const heading = (title) => out(`== ${title}`);

class ProofFailure extends Error {}

/**
 * Runs a command, collecting its output; with `echo` every line is also logged as it arrives. Never throws on a non-zero exit unless `must`.
 * `input` is written to the command's stdin: how a secret reaches a process of this proof without ever being an argument.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(cmd, args, { input, echo = false, must = false, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const lineOut = (sink) => {
      let pending = "";
      return (chunk) => {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) if (echo && line.trim() !== "") out(`  ${line.slice(0, 700)}`);
        sink(chunk);
      };
    };
    const onOut = lineOut((c) => { stdout += c; });
    const onErr = lineOut((c) => { stderr += c; });
    child.stdout.setEncoding("utf8").on("data", onOut);
    child.stderr.setEncoding("utf8").on("data", onErr);
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout, stderr };
      if (must && result.code !== 0) reject(new ProofFailure(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(stderr || stdout).trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const docker = (args, o) => run("docker", args, o);
/** A command inside the dind. */
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);

// ---- state, so cleanup knows what exists ------------------------------------------------------------------------------------------------
const state = { network: null, dind: false, built: [], stage: [], dindIp: null, clients: null, stubOffset: 0, results: [], sessionIds: [], minted: false };

function stageDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-${label}-`));
  state.stage.push(dir);
  return dir;
}

async function cleanup() {
  heading("cleanup");
  if (state.dind && state.sessionIds.length > 0) await deleteSessions().catch((e) => out(`the minted sessions could not be deleted: ${e.message}`));
  if (opts.keep && state.dind) {
    out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name}${state.network ? ` && docker network rm ${state.network}` : ""}`);
  } else {
    if (state.dind) await docker(["rm", "-fv", name]);
    if (state.network) await docker(["network", "rm", state.network]);
  }
  for (const image of opts["reuse-images"] ? [] : state.built) await docker(["image", "rm", "-f", image]);
  for (const dir of state.stage) rmSync(dir, { recursive: true, force: true });
  const left = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
  const images = await docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=*:${tag}*`]);
  out(opts.keep ? "cleanup: kept on request" : left.stdout.trim() === "" && images.stdout.trim() === "" ? "cleanup: no container, network, volume, image or temporary directory of this run is left" : `cleanup: STILL THERE: ${left.stdout.trim()} ${images.stdout.trim()}`);
}

// ---- the throwaway CA and the stand-in's certificate -------------------------------------------------------------------------------------

/** A CA made now, and a certificate of it for the three Google names (SANs: the clients check them). Returns the directory holding ca.crt, server.crt and server.key (the CA's own key is deleted). */
async function makePki() {
  const dir = stageDir("pki");
  const openssl = (args) => run("openssl", args, { cwd: dir, must: true });
  await openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=google-proof throwaway CA"]);
  await openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${GOOGLE_NAMES[0]}`]);
  writeFileSync(join(dir, "san.cnf"), `subjectAltName=${GOOGLE_NAMES.map((n) => `DNS:${n}`).join(",")}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "san.cnf"]);
  rmSync(join(dir, "ca.key"));
  out(`made a throwaway CA and a certificate for ${GOOGLE_NAMES.join(", ")} (valid two days; the CA's key is deleted)`);
  return dir;
}

// ---- images ---------------------------------------------------------------------------------------------------------------------------

const servicesImage = `assistant-services:${tag}`;
const workerImage = `assistant-worker:${tag}`;

async function buildImages(headImage) {
  heading("1. images: the services image built from this checkout, the head's base image and the Google Workspace image from this machine's store");
  state.built.push(servicesImage);
  await docker(["image", "inspect", headImage], { must: true }).catch(() => { throw new ProofFailure(`the head's base image ${headImage} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`); });
  await docker(["image", "inspect", GWS_IMAGE], { must: true }).catch(() => { throw new ProofFailure(`the Google Workspace image ${GWS_IMAGE} is not on this machine: docker pull it first`); });
  if (opts["reuse-images"]) {
    state.built.length = 0;
    await docker(["image", "inspect", servicesImage], { must: true });
    out(`reusing ${servicesImage}`);
    return;
  }
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", servicesImage, "."], { cwd: REPO, must: true });
  out(`built ${servicesImage} from this checkout`);
}

// ---- the dind -------------------------------------------------------------------------------------------------------------------------

async function startDind() {
  heading("2. the host: docker:dind with no bind mount, the images streamed in");
  let subnet;
  for (let i = 0; i < 40 && !subnet; i += 1) {
    const third = 100 + Math.floor(Math.random() * 150);
    const made = await docker(["network", "create", `${name}-net`, "--subnet", `192.168.${third}.0/24`, "--label", "assistant-google-proof=1"]);
    if (made.code === 0) subnet = `192.168.${third}`;
  }
  if (!subnet) throw new ProofFailure("no free 192.168.x.0/24 for the dind's network");
  state.network = `${name}-net`;
  state.dindIp = `${subnet}.2`;
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  else out(`${DIND_IMAGE} is already here: no pull`);
  // Memory off in the installation; the dind itself gets a ceiling so a runaway cannot take the box with it.
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "6g", "--network", state.network, "--ip", state.dindIp, "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--label", "assistant-google-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i += 1) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 59) throw new ProofFailure("the dind's engine did not answer in 60 s");
  }
  const info = await dx(["docker", "info", "--format", "{{.ServerVersion}} {{.Driver}}"], { must: true });
  const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", name], { must: true })).stdout);
  const binds = JSON.parse((await docker(["inspect", "--format", "{{json .HostConfig.Binds}}", name], { must: true })).stdout);
  if ((binds ?? []).length > 0 || mounts.some((m) => m.Type === "bind")) throw new ProofFailure(`the dind has a bind mount: ${JSON.stringify(mounts)}`);
  out(`the dind's engine: ${info.stdout.trim()}, address ${state.dindIp}; no host mount: ${mounts.map((m) => `${m.Type} ${m.Destination}`).join(", ")}`);
}

/** `docker save <ref> | docker exec -i <dind> docker load`. */
async function load(ref) {
  const t0 = Date.now();
  const r = await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", ref, name], { must: true });
  out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s) ${r.stdout.trim().split("\n").pop()}`);
}

async function loadImages(headImage) {
  for (const ref of [servicesImage, headImage]) await load(ref);
  // The real Google Workspace image, by the reference compose.yml pins (tag and digest): the engine must hold exactly that, or `compose up` would reach for the registry.
  await load(GWS_IMAGE.split("@")[0]);
  const held = await dx(["docker", "image", "inspect", "--format", "{{.Id}}", GWS_IMAGE]);
  if (held.code !== 0) throw new ProofFailure(`after the stream the dind's engine does not hold ${GWS_IMAGE}: ${(held.stderr || held.stdout).trim()}`);
  out(`the dind holds ${GWS_IMAGE} (${held.stdout.trim().slice(0, 19)}): compose.yml's own reference, streamed from this machine, not pulled`);
  // What the compose file pins by tag alone (the head's database and its search) comes from this machine's store when it is here; the dind pulls what it lacks.
  const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
  const refs = [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@") && /mongo|meilisearch/.test(r)))];
  for (const ref of refs) if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
  // `install.sh` wants a worker image of the version it is given. Nothing starts one here (no coding agent runs), so it is the services image under the worker's name.
  await dx(["docker", "tag", servicesImage, workerImage], { must: true });
  out(`${workerImage} is ${servicesImage} under another tag: the proof starts no coding agent`);
}

/** The Docker build context as a tar on stdin, so nothing of this machine's disk is bind-mounted into the dind. */
async function copyInto(dir, dest) {
  await docker(["cp", `${dir}/.`, `${name}:${dest}`], { must: true });
}

// ---- the install ----------------------------------------------------------------------------------------------------------------------

let dockerGid = "0";

/** A command in a container of the services image with the installation's root and the proof's directory, on the dind's own network, as `install.sh` starts the installer. */
async function inInstall(command, { echo = true, user = "1000:1000", docker: withDocker = false, extra = [] } = {}) {
  const args = ["docker", "run", "--rm", "--network", "host", "--user", user, ...(withDocker ? ["--group-add", dockerGid, "-v", "/var/run/docker.sock:/var/run/docker.sock"] : []),
    "-v", `${ROOT}:${ROOT}`, "-v", "/root/proof:/proof", "-v", "/root/proof/code:/opt/assistant/packages/install/google-proof:ro",
    "-e", `HOME=${ROOT}/admin`, "-e", `ASSISTANT_SVC_HOME=${ROOT}/home`, "-e", `ASSISTANT_ROOT=${ROOT}`, "-e", `ASSISTANT_REPO_ROOT=${ROOT}/product`, "-e", "NODE_EXTRA_CA_CERTS=/proof/ca/ca.crt", ...extra,
    servicesImage, ...command];
  return dx(args, { echo });
}

const step = (phase) => ["node", "packages/install/google-proof/steps.mjs", phase, "--root", ROOT, "--tenant", TENANT];
const composeFile = `${ROOT}/product/deploy/compose/compose.yml`;

async function until(what, fn, timeoutMs, everyMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() >= deadline) throw new ProofFailure(`${what}: not after ${Math.round(timeoutMs / 1000)} s`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

const stubLog = async () => (await dx(["cat", "/root/proof/stub-log/requests.jsonl"])).stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));

/**
 * Makes the clients and the stand-in's files, puts the Google names in the dind's hosts file (pointing at its loopback) and starts the stand-in on the host network. It runs BEFORE the install
 * so that the `gws-accounts` container, which reads the hosts file when it is created, is created after it.
 */
async function startStub(pki) {
  heading(`3. the stand-in for Google: ${GOOGLE_NAMES.join(", ")} on the dind's loopback (127.0.0.1:443), names in its hosts`);
  await dx(["mkdir", "-p", "/root/proof/code", "/root/proof/evidence", "/root/proof/stub/tls", "/root/proof/stub-log", CA_DIR], { must: true });
  await dx(["chmod", "-R", "777", "/root/proof"], { must: true });
  await dx(["sh", "-c", `echo "127.0.0.1 ${GOOGLE_NAMES.join(" ")}" >> /etc/hosts`], { must: true });
  const config = {
    tls: { cert: "/stub/tls/server.crt", key: "/stub/tls/server.key" },
    listen: [{ address: "127.0.0.1", port: 443 }],
    clientsFile: "/stub/clients.json",
    accounts: [{ email: FIRST.email }, { email: SECOND.email }, { email: STRANGER }, { email: REFUSER, deny: true }],
    defaultAccount: STRANGER,
    logFile: "/stub-log/requests.jsonl",
    secretsFile: "/stub-log/secrets.jsonl",
  };
  const ctx = stageDir("stub");
  mkdirSync(join(ctx, "tls"));
  cpSync(join(pki, "server.crt"), join(ctx, "tls", "server.crt"));
  cpSync(join(pki, "server.key"), join(ctx, "tls", "server.key"));
  cpSync(join(REPO, "packages/install/google-proof/stub-google.mjs"), join(ctx, "stub-google.mjs"));
  writeFileSync(join(ctx, "config.json"), JSON.stringify(config, null, 2));
  writeFileSync(join(ctx, "clients.json"), JSON.stringify(state.clients));
  await copyInto(ctx, "/root/proof/stub");
  await docker(["cp", join(pki, "ca.crt"), `${name}:${CA_DIR}/ca.crt`], { must: true });
  await dx(["cp", "/root/proof/stub/clients.json", "/root/proof/clients.json"], { must: true });
  await dx(["chmod", "-R", "a+rX", "/root/proof"], { must: true });
  // Root in the container: it binds port 443. It is the services image, so the stand-in is the only thing in it that is not the product's.
  await dx(["docker", "run", "-d", "--name", STUB, "--network", "host", "--user", "0:0", "--init", "-v", "/root/proof/stub:/stub:ro", "-v", "/root/proof/stub-log:/stub-log", "-e", "STUB_CONFIG=/stub/config.json", servicesImage, "node", "/stub/stub-google.mjs"], { must: true });
  for (let i = 0; i < 30; i += 1) {
    const logs = await dx(["docker", "logs", STUB]);
    if (/stub-google listens on/.test(logs.stdout + logs.stderr)) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 29) throw new ProofFailure(`the stand-in did not start: ${logs.stdout}${logs.stderr}`);
  }
  out(`the stand-in listens on 127.0.0.1:443 for ${GOOGLE_NAMES.join(", ")}; clients: ${state.clients.map((c) => `${c.label} (made now, held in the dind's /root/proof/clients.json)`).join(", ")}; accounts at Google: ${config.accounts.map((a) => a.email + (a.deny ? " (refuses)" : "")).join(", ")}`);
  const probe = await dx(["docker", "run", "--rm", "--network", "host", "-e", "NODE_EXTRA_CA_CERTS=/root-ca.crt", "-v", `${CA_DIR}/ca.crt:/root-ca.crt:ro`, servicesImage, "node", "-e",
    `fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList").then((r)=>console.log("HTTP "+r.status),(e)=>console.log("ERROR "+(e.cause?.code??e.message)))`]);
  out(`a client with the throwaway CA, asking www.googleapis.com without a token: ${probe.stdout.trim()}`);
  if (!/HTTP 401/.test(probe.stdout)) throw new ProofFailure("the stand-in is not reached by the Google names, or its certificate is not trusted");
  state.stubOffset = (await stubLog()).length;
}

async function install(headImage) {
  heading("4. install.sh from zero on the compose profile, trimmed to dispatch and Settings (no memory), with three people and one Google account added by hand");
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  // The proof's own code, mounted over the image's copy of its directory: what runs inside the installation is this checkout's, whatever the image was built from.
  await copyInto(join(REPO, "packages/install/google-proof"), "/root/proof/code");
  await dx(["chmod", "-R", "a+rX", "/root/proof"], { must: true });
  await dx(["sh", "-c", "umask 022; mkdir -p /root/secrets"], { must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n`, must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/anthropic-key"], { input: `key-${randomBytes(9).toString("hex")}\n`, must: true });
  const args = ["sh", "/root/install.sh", "--version", tag, "--head-image", headImage, "--root", ROOT, "--id", TENANT,
    "--domain", "proof.example.test", "--ingress", "none", "--features", "standard", "--no-memory",
    "--anthropic-base-url", "http://127.0.0.1:4410", "--anthropic-api-key-file", "/root/secrets/anthropic-key",
    "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--yes"];
  dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
  const first = await dx([...args, "--skip-up"], { echo: true });
  if (first.code !== 0) throw new ProofFailure(`install.sh --skip-up exited ${first.code}`);
  out("install.sh --skip-up wrote and rendered the installation; nothing was started. Now the tenant file is trimmed, three people are declared and the first Google account is added by hand:");
  const trim = await inInstall(step("tenant-trim"));
  if (trim.code !== 0) throw new ProofFailure("trimming the tenant failed");
  const second = await dx(args, { echo: true });
  if (second.code !== 0) throw new ProofFailure(`install.sh exited ${second.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does): the install already runs gws-accounts, with the first account");
}

/** The proof's own layer on ITS COPY of compose.yml (the product copy `install.sh` makes, which is what every later `up` reads), then the stack is brought up again so that the container carries it. */
async function trustTheCa() {
  heading("4b. the proof's own layer: the throwaway CA for the gws-accounts container, on the dind's copy of compose.yml");
  await dx(["sh", "-c", `mkdir -p ${BUNDLE_DIR} && cp ${CA_DIR}/ca.crt ${BUNDLE_DIR}/ca.crt && chmod 0755 ${BUNDLE_DIR} && chown -R 1000:1000 ${BUNDLE_DIR}`], { must: true });
  const bundle = await dx(["docker", "run", "--rm", "--user", "0", "--entrypoint", "/bin/sh", "-v", `${BUNDLE_DIR}:/ca`, GWS_IMAGE, "-c",
    'cat "$(/app/.venv/bin/python -c "import certifi;print(certifi.where())")" /ca/ca.crt > /ca/bundle.pem && chmod 0644 /ca/bundle.pem && grep -c "BEGIN CERTIFICATE" /ca/bundle.pem']);
  if (bundle.code !== 0) throw new ProofFailure(`the CA bundle was not made: ${bundle.stderr}`);
  out(`${BUNDLE_DIR}/bundle.pem: the image's own certifi bundle plus the throwaway CA (${bundle.stdout.trim()} certificates)`);
  const layer = await inInstall(step("compose-layer"));
  if (layer.code !== 0) throw new ProofFailure("the compose layer failed");
  const before = (await dx(["docker", "inspect", "--format", "{{.Id}}", GWS_CONTAINER], { must: true })).stdout.trim();
  // Only this container: what the Settings job's own `up` does (`units`). The wait for its health is the proof's: the first start of the Google server takes a minute or two on a loaded box.
  const stateDir = `${ROOT}/admin/.local/state/assistant/${TENANT}`;
  const up = await inInstall(["docker", "compose", "-f", composeFile, "--project-directory", stateDir, "--env-file", `${stateDir}/compose.env`, "up", "-d", "gws-accounts"], { docker: true });
  if (up.code !== 0) throw new ProofFailure(`docker compose up -d gws-accounts exited ${up.code}`);
  await until("the gws-accounts container is recreated and healthy", async () => {
    const r = await dx(["docker", "inspect", "--format", "{{.Id}} {{.State.Health.Status}}", GWS_CONTAINER]);
    const [id, health] = r.stdout.trim().split(" ");
    return id !== before && health === "healthy";
  }, 480_000, 3000);
  const env = (await dx(["docker", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", GWS_CONTAINER], { must: true })).stdout.split("\n").filter((l) => /^(SSL_CERT_FILE|REQUESTS_CA_BUNDLE|HTTPLIB2_CA_CERTS|FASTMCP_LOG_LEVEL)=/.test(l));
  out(`the gws-accounts container was recreated on the layered copy, healthy; its environment: ${env.join(", ")}`);
}

// ---- the head's sessions --------------------------------------------------------------------------------------------------------------

/**
 * What runs INSIDE the head (a script on stdin, nothing written into the container): the head's own `createSession` and `generateToken`, as the owner's end-to-end checks do (AGENTS.md: "Signing in as the owner for an end-to-end check needs no password").
 * `mint` makes a session and an access token for each person; `delete` removes each session by its `_id` and nothing else.
 */
const HEAD_SCRIPT = `
const moduleAlias = require('module-alias');
moduleAlias.addAlias('~', '/app/api');
const { connectDb } = require('~/db');
(async () => {
  await connectDb();
  const models = require('~/models');
  const mongoose = require('mongoose');
  if (process.env.PROOF_MODE === 'delete') {
    let removed = 0;
    for (const id of (process.env.PROOF_IDS || '').split(',').filter(Boolean)) removed += (await mongoose.models.Session.deleteOne({ _id: id })).deletedCount;
    console.log('DELETED:' + removed);
    process.exit(0);
  }
  const out = {};
  for (const email of (process.env.PROOF_EMAILS || '').split(',').filter(Boolean)) {
    const user = await models.findUser({ email });
    if (!user) { out[email] = null; continue; }
    const ttl = 2 * 60 * 60 * 1000;
    const { session } = await models.createSession(String(user._id), { expiresIn: ttl });
    out[email] = { userId: String(user._id), sessionId: String(session._id), token: await models.generateToken(user, ttl) };
  }
  console.log('MINT:' + JSON.stringify(out));
  process.exit(0);
})().catch((e) => { console.error('FAILED:' + e.message); process.exit(1); });
`;

const headNode = (env, input) => dx(["docker", "exec", "-i", "-w", "/app/api", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), HEAD, "node", "-"], { input });

async function deleteSessions() {
  const ids = state.sessionIds.splice(0);
  const r = await headNode({ PROOF_MODE: "delete", PROOF_IDS: ids.join(",") }, HEAD_SCRIPT);
  const removed = /DELETED:(\d+)/.exec(r.stdout)?.[1];
  out(`the ${ids.length} sessions the proof minted were deleted by their _id (${removed ?? "?"} removed); no other session was touched`);
}

/** The three people who use the wizard's doors get an account in the head (an ordinary user, a password nobody keeps) and a session each; the steps use the access tokens. */
async function mintSessions() {
  heading("4c. head accounts and sessions for the three people");
  const people = [...Object.values(PEOPLE).map((p) => p.email), "admin@example.test"];
  for (const email of people) {
    const password = `proof-${randomBytes(12).toString("hex")}`;
    const made = await dx(["docker", "exec", "-i", HEAD, ...createUserArgs({ container: HEAD, email, name: email.split("@")[0] }).slice(3)], { input: `${password}\n` });
    const said = (made.stdout + made.stderr).replace(/\x1b\[[0-9;]*m/g, "");
    if (!/User created successfully|already exists/.test(said)) throw new ProofFailure(`the account ${email} could not be made: ${said.trim().split("\n").slice(-2).join(" ")}`);
    out(`the head account ${email}: ${/already exists/.test(said) ? "already there" : "created (an ordinary user; the password is nobody's)"}`);
  }
  if (state.sessionIds.length > 0) await deleteSessions();
  const minted = await headNode({ PROOF_MODE: "mint", PROOF_EMAILS: people.join(",") }, HEAD_SCRIPT);
  const line = minted.stdout.split("\n").find((l) => l.startsWith("MINT:"));
  if (!line) throw new ProofFailure(`the head minted nothing: ${(minted.stdout + minted.stderr).trim().split("\n").slice(-4).join(" | ")}`);
  const sessions = JSON.parse(line.slice(5));
  for (const email of people) if (!sessions[email]) throw new ProofFailure(`the head has no account ${email}`);
  state.sessionIds = people.map((email) => sessions[email].sessionId);
  await dx(["sh", "-c", "umask 022; cat > /root/proof/head-sessions.json"], { input: JSON.stringify(sessions), must: true });
  state.minted = true;
  out(`minted ${people.length} sessions inside the head with its own createSession (ids ${state.sessionIds.map((id) => id.slice(0, 6)).join(", ")}...; the access tokens are in /proof/head-sessions.json of the dind and in no log)`);
}

// ---- the stand-in's log ---------------------------------------------------------------------------------------------------------------

/** Prints what the stand-in saw since the last call, one line per request: never a credential, only its class. */
async function showStubLog(title) {
  const all = await stubLog();
  const fresh = all.slice(state.stubOffset).filter((e) => e.kind !== "tcp");
  state.stubOffset = all.length;
  out(`the stand-in's log, ${title}: ${fresh.length} requests`);
  for (const e of fresh) {
    const what = e.kind === "google" ? `${e.host} ${e.step}${e.grant ? ` ${e.grant}` : ""}: client ${e.client ?? "-"} ${e.outcome ?? `credential ${e.credential}`}${e.pkce ? `, PKCE ${e.pkce}` : ""}${e.account ? `, account ${e.account}` : ""}${e.authMethod ? `, secret in the ${e.authMethod}` : ""} -> ${e.status}` : `${e.kind} ${e.host ?? ""} ${e.path ?? ""} -> ${e.status}`;
    out(`  stub| ${what}`);
  }
  return fresh;
}

const count = (entries, test) => entries.filter(test).length;

// ---- what the proof checks outside the steps --------------------------------------------------------------------------------------------

async function check(label, fn) {
  const t0 = Date.now();
  heading(label);
  try {
    await fn();
    state.results.push({ label, ok: true, seconds: Math.round((Date.now() - t0) / 1000) });
    out(`PASS ${label}`);
  } catch (e) {
    state.results.push({ label, ok: false, seconds: Math.round((Date.now() - t0) / 1000), why: e.message });
    throw e;
  }
}

const stepRun = async (phase) => {
  const r = await inInstall(step(phase), { docker: true });
  if (r.code !== 0) throw new ProofFailure(`the ${phase} steps failed`);
};

const needSessions = async () => {
  if (!state.minted) await mintSessions();
};

async function phaseDoors() {
  await needSessions();
  await stepRun("doors");
  const fresh = await showStubLog("after the refusals");
  if (fresh.length > 0) throw new ProofFailure("a refused request reached Google's stand-in");
}

async function phaseWizard() {
  await needSessions();
  await stepRun("wizard");
  const fresh = await showStubLog("after the wizard's run");
  const exchange = fresh.find((e) => e.step === "token" && e.grant === "authorization_code");
  if (!exchange || exchange.outcome !== "ok" || exchange.client !== SECOND.client || exchange.pkce !== "verified") throw new ProofFailure("the stand-in never saw a valid code exchange of the wizard's client");
  if (count(fresh, (e) => e.step === "authorize" && e.outcome === "ok" && e.account === SECOND.email) === 0) throw new ProofFailure("the consent page never signed the wizard's account in");
  const refused = fresh.filter((e) => e.outcome && e.outcome !== "ok");
  out(`requests the stand-in's strict side refused during the sign-in: ${refused.length}${refused.length > 0 ? ` (${refused.map((e) => `${e.step}: ${e.outcome}`).join(", ")})` : ""}`);
  if (refused.length > 0) throw new ProofFailure("the real server's sign-in was refused by the strict stand-in");
}

async function phaseCheck() {
  await needSessions();
  await stepRun("check");
  await showStubLog("after the checks");
  heading("4d. assistant doctor: each hosted server answers tools/list");
  const doctor = await inInstall(["node", "packages/cli/bin/assistant.mjs", "doctor", "--tenant", TENANT, "--compose", composeFile], { docker: true, echo: false });
  const lines = (doctor.stdout + doctor.stderr).split("\n").filter((l) => /server gws-|gws-accounts|install-server/.test(l));
  for (const l of lines) out(`  doctor| ${l.trim().slice(0, 300)}`);
  if (doctor.code !== 0) throw new ProofFailure(`doctor --compose exited ${doctor.code}: ${(doctor.stdout + doctor.stderr).trim().split("\n").slice(-6).join(" | ")}`);
  for (const account of [FIRST, SECOND]) if (!lines.some((l) => l.includes(`server ${account.name}: pass`) && /tools\/list/.test(l))) throw new ProofFailure(`doctor has no passing tools/list row for ${account.name}`);
  out("doctor exited 0; both hosted Google servers answer tools/list");
}

async function phaseNegatives() {
  await needSessions();
  await stepRun("negatives");
  const fresh = await showStubLog("during the negative cases");
  const exchanges = fresh.filter((e) => e.step === "token" && e.grant === "authorization_code");
  out(`code exchanges the stand-in saw: ${exchanges.map((e) => `${e.account} ${e.outcome}`).join(", ")} (the wrong account's was a good exchange: Google cannot know the pin; the service refused it afterwards)`);
  if (count(exchanges, (e) => e.account === STRANGER && e.outcome === "ok") !== 1 || count(exchanges, (e) => e.account === FIRST.email && e.outcome === "ok") !== 1) throw new ProofFailure("the exchanges are not the wrong account's and the first account's");
  if (count(fresh, (e) => e.step === "authorize" && e.outcome === "access_denied") !== 1) throw new ProofFailure("the refused consent was not asked for once");
  if (count(fresh, (e) => e.step === "token" && e.outcome && e.outcome !== "ok") > 0) throw new ProofFailure("a code exchange of the real server was refused by the strict stand-in");
}

/** The secrets of the run are looked for in every place a container, a file or a record could hold them (`google-proof/evidence.mjs`). */
async function phaseEvidence() {
  await needSessions();
  heading("6. where the secrets are");
  const ids = (await dx(["docker", "ps", "-aq"], { must: true })).stdout.split("\n").filter(Boolean);
  await dx(["sh", "-c", `docker inspect ${ids.join(" ")} > /root/proof/evidence/inspect.json`], { must: true });
  await dx(["sh", "-c", `rm -rf /root/proof/evidence/logs; mkdir -p /root/proof/evidence/logs; for n in $(docker ps -a --format '{{.Names}}'); do docker logs "$n" > "/root/proof/evidence/logs/$n.log" 2>&1; done`], { must: true });
  // What each process of the Google container holds in its environment, read inside it by its own user; the secrets are given on stdin, never as arguments.
  const script = `
import json, os, sys, glob
secrets = json.loads(sys.stdin.read())
out = []
for env_path in sorted(glob.glob('/proc/[0-9]*/environ')):
    pid = env_path.split('/')[2]
    try:
        env = open(env_path, 'rb').read().decode('utf8', 'replace')
        cmd = open('/proc/%s/cmdline' % pid, 'rb').read().decode('utf8', 'replace').replace('\\0', ' ').strip()
    except OSError:
        continue
    if pid == str(os.getpid()) or ('guard.py' not in cmd and 'accounts.py' not in cmd):
        continue
    mount = ''
    for line in env.split('\\0'):
        if line.startswith('GWS_GUARD_MOUNT_NAME='):
            mount = line.split('=', 1)[1]
    out.append({'pid': int(pid), 'cmd': cmd[:90], 'mount': mount, 'main': secrets['main'] in env, 'work': secrets['work'] in env})
print(json.dumps(out))`;
  const env = await dx(["docker", "exec", "-i", GWS_CONTAINER, "/app/.venv/bin/python", "-c", script], { input: JSON.stringify(Object.fromEntries(state.clients.map((c) => [c.label, c.secret]))) });
  if (env.code !== 0) throw new ProofFailure(`the Google container's environments could not be read: ${env.stderr}`);
  await dx(["sh", "-c", "umask 022; cat > /root/proof/evidence/gws-env.json"], { input: env.stdout, must: true });
  out(`collected: docker inspect of ${ids.length} containers (the stand-in and the head included), docker logs of each, the environment of each process of ${GWS_CONTAINER}`);
  // A positive control: a file made now that holds a secret of the run must be found by the same sweep (a sweep that finds nothing proves nothing until it is shown to find something).
  await dx(["sh", "-c", `umask 022; cat > ${ROOT}/home/proof-canary.txt`], { input: `${state.clients[0].secret}\n`, must: true });
  const r = await inInstall(["node", "packages/install/google-proof/evidence.mjs", "--root", ROOT, "--tenant", TENANT], { docker: false });
  await dx(["rm", "-f", `${ROOT}/home/proof-canary.txt`]);
  if (r.code !== 0) throw new ProofFailure("a secret is in a place it should not be");
  const stubSeen = (await dx(["sh", "-c", "wc -l < /root/proof/stub-log/secrets.jsonl"])).stdout.trim();
  out(`the stand-in's own secrets file: ${stubSeen} entries (the double must see them; it is outside every place counted above)`);
}

const PHASE_FN = { doors: phaseDoors, wizard: phaseWizard, check: phaseCheck, negatives: phaseNegatives, evidence: phaseEvidence };

// ---- main -----------------------------------------------------------------------------------------------------------------------------

async function diagnostics() {
  heading("diagnostics");
  if (!state.dind) return;
  const ps = await dx(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"]);
  out(`containers in the dind:\n${ps.stdout}`);
  const bad = ps.stdout.split("\n").filter((l) => /unhealthy|Exited|Restarting/.test(l)).map((l) => l.split("\t")[0]);
  for (const container of bad.slice(0, 6)) {
    const logs = await dx(["docker", "logs", "--tail", "25", container]);
    out(`--- ${container}\n${(logs.stdout + logs.stderr).trim()}`);
  }
  for (const c of [STUB, GWS_CONTAINER, "assistant-settings", HEAD]) {
    const logs = await dx(["docker", "logs", "--tail", "25", c]);
    out(`--- ${c}\n${(logs.stdout + logs.stderr).trim().replace(/(code=)[^&\s]+/g, "$1<code>")}`);
  }
  const failed = await dx(["sh", "-c", `ls -t ${ROOT}/admin/.local/state/assistant/${TENANT}/settings/jobs 2>/dev/null | head -2`]);
  for (const f of failed.stdout.split("\n").filter(Boolean)) {
    const job = await dx(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/settings/jobs/${f}`]);
    out(`--- job ${f}\n${job.stdout.slice(0, 2500)}`);
  }
}

async function main() {
  const headImage = opts["head-image"] ?? defaultBaseImage(REPO);
  out(`google proof ${runId}: head ${headImage}, product ${tag}, phases ${phases.join(",")}`);
  if (opts.attach) {
    if (!opts.tag || !opts["reuse-images"] || !opts.only) throw new ProofFailure("--attach needs --tag, --reuse-images and --only");
    opts.keep = true;
    state.dind = true;
    const net = JSON.parse((await docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", name], { must: true })).stdout);
    state.network = Object.keys(net)[0];
    dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
    state.clients = JSON.parse((await dx(["cat", "/root/proof/clients.json"], { must: true })).stdout);
    state.stubOffset = (await stubLog()).length;
    await dx(["rm", "-rf", "/root/proof/code"], { must: true });
    await dx(["mkdir", "-p", "/root/proof/code"], { must: true });
    await copyInto(join(REPO, "packages/install/google-proof"), "/root/proof/code");
    await dx(["chmod", "-R", "a+rX", "/root/proof"], { must: true });
    out(`attached to ${name}; the stand-in's log holds ${state.stubOffset} entries already`);
  } else {
    // Made now: the Google clients of the two accounts. Their ids and secrets exist in this process, in the stand-in's files and, as a person uploads them, in the installation.
    state.clients = makeClients();
    const pki = await makePki();
    await buildImages(headImage);
    await startDind();
    heading("2b. the images");
    await loadImages(headImage);
    await startStub(pki);
    await install(headImage);
    await trustTheCa();
    state.stubOffset = (await stubLog()).length;
  }
  heading("5. what the people do");
  const labels = {
    doors: "2. the doors: the supporter and the custom person are refused the client file, the sign-in and the addition",
    wizard: "3. the wizard's run as the keyholder: client file, change, job, container recreated, sign-in with the pasted address",
    check: "4. the check as the person, list_calendars, the first account, the guard, doctor",
    negatives: "5. another person's sign-in, the wrong account, a refused consent, an address that is not the flow's",
    evidence: "6. the secrets appear nowhere they should not",
  };
  for (const p of phases) await check(labels[p], PHASE_FN[p]);
}

let failure = null;
let cleaning = false;
const watchdog = setTimeout(() => {
  out(`the proof ran ${WATCHDOG_MIN} minutes: cut off`);
  void finish(new ProofFailure(`exceeded ${WATCHDOG_MIN} minutes`));
}, WATCHDOG_MIN * 60_000);

async function finish(error) {
  if (cleaning) return;
  cleaning = true;
  failure = error ?? failure;
  clearTimeout(watchdog);
  if (failure) {
    out(`FAILED: ${failure.message}`);
    await diagnostics().catch(() => {});
  }
  await cleanup().catch((e) => out(`cleanup failed: ${e.message}`));
  heading("summary");
  for (const r of state.results) out(`${r.ok ? "PASS" : "FAIL"}  ${r.label} (${r.seconds} s)${r.ok ? "" : `: ${r.why}`}`);
  out(failure ? `RESULT: FAILED after ${stamp()}` : `RESULT: PASSED after ${stamp()}`);
  // The log file is flushed before the process ends: its last lines are the result.
  await new Promise((resolve) => (logFile ? logFile.end(resolve) : resolve()));
  process.exit(failure ? 1 : 0);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
