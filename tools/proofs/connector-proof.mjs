#!/usr/bin/env node
// The two connector wizards' server side, proven in a Docker-in-Docker host: a person who holds one addition capability only is refused what belongs to the other; an MCP server is
// found by its address (OAuth with dynamic registration, tools not listable before sign-in), added the way the wizard builds it, applied, and the person is signed in through the head's own sign-in and
// checked; the tools the person confirms run freely and the others ask; a catalog connector with a key is tested, added, applied and checked as the person; and the key appears nowhere it should not.
//
//   deploy/install/connector-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// What is the product and what is not:
//
//   the product    the services image built from this checkout, `install.sh` (the compose profile, `harness: container`), the Settings service and its routes (the catalog, discover, test, check,
//                  classify, changes, jobs), the head (the fork's image: its MCP client, its sign-in, its check route, its approval policy), the roles of the tenant file
//   the doubles    a stand-in for two MCP servers (`connector-proof/stub-mcp.mjs`): one OAuth-protected per the MCP authorization spec (dynamic registration, PKCE S256, refresh), one that wants a key at
//                  the host and path of the catalog's first key entry. A throwaway CA made by this run signs their certificate; it is trusted by an extra layer on the services image and on the head's
//                  image (NODE_EXTRA_CA_CERTS): that layer is the proof's own, a real server needs none. The stand-ins listen on a public-looking address added to the dind's loopback
//                  (34.120.5.50, which the connector address guard accepts) and, to show the guard refuse, on a private one (10.77.5.50); the dind's hosts file names them.
//                  The model is nothing: a real agent turn needs one, so "asks first" is proven from the rendered
//                  approval policy, the head's own policy function applied to it, and the check route's refusal (see the evidence, "what proves asks")
//   in the dind    no egress policy: this is not the isolation proof. The dind has no bind mount, and is removed with everything it made. Memory (Hindsight) is off unless --memory is given
//
// In order: 1 images and CA  2 the dind, the images streamed in  3 `install.sh` (standard preset, then trimmed to dispatch and Settings: no memory; four roles) on the compose profile
// 4 the stand-ins, their addresses and names in the dind's hosts, the head and Settings restarted to read them  5 the steps (`connector-proof/steps.mjs`, inside the installation) with the stand-in's
// log read after each  6 where the key is, and where it is not (`connector-proof/evidence.mjs`).
//
// Phases (--only), in this order; each depends on the ones before it that it names. With --memory the phase `memory` runs first (and is the only one that needs memory):
//   memory       doctor's row `metadata address from a bridge container` is shown passing: Hindsight runs on its own bridge and its container, asked with `docker exec`, gets no answer from the metadata address
//   capability   (i) which person is refused what: the catalog, the test of a catalog entry, the discovery and the test of an address, an addition by address
//   discover     (ii) the OAuth stand-in says oauth_dcr with tools not listable; a private address is refused and never reached; the key stand-in says key, then bad_key, then lists its tools
//   oauth        (iii) the OAuth stand-in added by its address (a change the way the wizard builds it), applied (the head restarts), the person signed in through the head's own sign-in (needs: install)
//   tools        (iv, v) the head's check route lists 4 tools and records the check; the classification is applied; the rendered policy and the head's own policy function on it; the stand-in's log shows no write was
//                called (needs: oauth)
//   catalog      (vi) the first key entry of the catalog: test with a wrong and the right key, the addition (what add_supported alone may do), applied, checked as the person, recorded
//   refusals     (vii) an address with add_supported only, a catalog connector with add_custom only, an edit of an existing connector by each (needs: oauth, catalog)
//   evidence     the key is in no `docker inspect` command, container log, audit entry, history commit, answer or file but the ones the design puts it in (needs: catalog)
//
// Options:
//   --head-image <ref>   the head's base image (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --tag <tag>          the tag of the product images this run builds (default: cp-<run id>)
//   --reuse-images       the product images for --tag are already here: do not build them (and do not remove them)
//   --memory             leave memory on in the installation (Hindsight and the memory gate run, the voice mounts both archives) and run the phase `memory`; the dind gets 8 GB, and Hindsight's image is
//                        streamed in from this machine when it is here (it is 4 GB, and the dind would pull it from the registry otherwise)
//   --keep               leave the dind running at the end (it is named in the last line); remove it with `docker rm -fv <name>`
//   --attach <name>      carry on in a dind a previous run left with --keep (it is installed, with the stand-ins running): needs --tag, --reuse-images and --only. For iterating on a step; not a proof
//   --only <phases>      comma-separated: capability,discover,oauth,tools,catalog,refusals,evidence (default all, in this order; the phases depend on the ones before them)
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { isPublicAddress } from "../../src/services/websearch/url-guard.mjs";
import { createUserArgs } from "../../src/install/admin.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";
import { NOTES, OAUTH_HOST, PRIVATE_ADDRESS, PRIVATE_HOST, PUBLIC_ADDRESS, keyEntry, oauthEntry } from "./connector-proof/steps.mjs";
import { PEOPLE } from "./connector-proof/tenant-edit.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/vera";
const TENANT = "vera";
const ALL_PHASES = ["capability", "discover", "oauth", "tools", "catalog", "refusals", "evidence"];
/** The longest a proof may take before it is cut off and cleaned up (four applies, each a render and a head restart). */
const WATCHDOG_MIN = 75;
const HEAD = "vera-librechat";
const STUB = "mcp-stub";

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
    memory: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    attach: { type: "string" },
    only: { type: "string" },
    log: { type: "string" },
  },
});

const runId = randomBytes(4).toString("hex");
const name = opts.attach ?? `cproof-${runId}`;
const tag = opts.tag ?? `cp-${runId}`;
const known = opts.memory ? ["memory", ...ALL_PHASES] : ALL_PHASES;
const chosen = opts.only ? opts.only.split(",").map((s) => s.trim()) : ALL_PHASES;
for (const p of chosen) if (!known.includes(p)) throw new Error(`--only: unknown phase ${p} (have ${known.join(", ")}${p === "memory" ? "; memory needs --memory" : ""})`);
const phases = opts.memory && !chosen.includes("memory") ? ["memory", ...chosen] : chosen;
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
const state = { network: null, dind: false, built: [], stage: [], dindIp: null, key: null, stubOffset: 0, results: [], sessionIds: [], minted: false };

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

// ---- what the stand-ins answer as ---------------------------------------------------------------------------------------------------------

/** The catalog's first key entry and first OAuth entry: the stand-ins answer at their hosts and paths. */
const KEY = keyEntry();
const OAUTH_ENTRY = oauthEntry();
if (!KEY || !OAUTH_ENTRY) throw new Error("the catalog has no entry that wants a key, or none that signs in with OAuth: the proof has nothing to stand in for");
const KEY_HOST = new URL(KEY.url).hostname;
const KEY_PATH = new URL(KEY.url).pathname;
const OAUTH_ENTRY_HOST = new URL(OAUTH_ENTRY.url).hostname;
const OAUTH_ENTRY_PATH = new URL(OAUTH_ENTRY.url).pathname;
const NAMES = [OAUTH_HOST, PRIVATE_HOST, KEY_HOST, OAUTH_ENTRY_HOST];

// ---- the throwaway CA and the stand-ins' certificate -------------------------------------------------------------------------------------

/** A CA made now, and a certificate of it for every name of the stand-ins (SANs: the clients check them). Returns the directory holding ca.crt, server.crt and server.key (the CA's own key is deleted). */
async function makePki() {
  const dir = stageDir("pki");
  const openssl = (args) => run("openssl", args, { cwd: dir, must: true });
  await openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=connector-proof throwaway CA"]);
  await openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${NAMES[0]}`]);
  writeFileSync(join(dir, "san.cnf"), `subjectAltName=${NAMES.map((n) => `DNS:${n}`).join(",")}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "san.cnf"]);
  rmSync(join(dir, "ca.key"));
  out(`made a throwaway CA and a certificate for ${NAMES.join(", ")} (valid two days; the CA's key is deleted)`);
  return dir;
}

// ---- images ---------------------------------------------------------------------------------------------------------------------------

const servicesImage = `vera-services:${tag}`;
const servicesBase = `vera-services-base:${tag}`;
const headProofImage = `vera-librechat:${tag}`;

/** The one line that makes a throwaway CA trusted by Node: the services' and the head's own trust store. A real server needs none of it. */
const CA_PATH = "/usr/local/share/ca-certificates/connector-proof-ca.crt";

async function buildImages(pki, headImage) {
  heading("1. images: the product built from this checkout, the CA layer on the services and on the head");
  state.built.push(servicesBase, servicesImage, headProofImage);
  if (opts["reuse-images"]) {
    state.built.length = 0;
    for (const image of [servicesImage, headProofImage]) await docker(["image", "inspect", image], { must: true });
    out(`reusing ${servicesImage} and ${headProofImage}`);
    return;
  }
  await docker(["image", "inspect", headImage], { must: true }).catch(() => { throw new ProofFailure(`the head's base image ${headImage} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`); });
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", servicesBase, "."], { cwd: REPO, must: true });
  out(`built ${servicesBase}`);
  const servicesCtx = stageDir("services");
  cpSync(join(pki, "ca.crt"), join(servicesCtx, "ca.crt"));
  writeFileSync(join(servicesCtx, "Dockerfile"), `FROM ${servicesBase}\nUSER root\nCOPY ca.crt ${CA_PATH}\nRUN update-ca-certificates\nENV NODE_EXTRA_CA_CERTS=${CA_PATH}\nUSER 1000:1000\n`);
  await docker(["build", "-t", servicesImage, servicesCtx], { must: true });
  out(`built ${servicesImage}: ${servicesBase} plus the throwaway CA (the proof's double)`);
  const headCtx = stageDir("head");
  cpSync(join(pki, "ca.crt"), join(headCtx, "ca.crt"));
  writeFileSync(join(headCtx, "Dockerfile"), `FROM ${headImage}\nUSER root\nCOPY ca.crt /tmp/proof-ca.crt\nRUN mkdir -p ${dirname(CA_PATH)} && chmod 0755 ${dirname(CA_PATH)} && install -m 0644 /tmp/proof-ca.crt ${CA_PATH} && rm /tmp/proof-ca.crt\nUSER 1000:1000\nENV NODE_EXTRA_CA_CERTS=${CA_PATH}\n`);
  await docker(["build", "-t", headProofImage, headCtx], { must: true });
  out(`built ${headProofImage}: ${headImage} plus the throwaway CA in NODE_EXTRA_CA_CERTS (the proof's double; the head's own code is untouched)`);
}

// ---- the dind -------------------------------------------------------------------------------------------------------------------------

async function startDind() {
  heading("2. the host: docker:dind with no bind mount, the images streamed in");
  let subnet;
  for (let i = 0; i < 40 && !subnet; i += 1) {
    const third = 100 + Math.floor(Math.random() * 150);
    const made = await docker(["network", "create", `${name}-net`, "--subnet", `192.168.${third}.0/24`, "--label", "vera-connector-proof=1"]);
    if (made.code === 0) subnet = `192.168.${third}`;
  }
  if (!subnet) throw new ProofFailure("no free 192.168.x.0/24 for the dind's network");
  state.network = `${name}-net`;
  state.dindIp = `${subnet}.2`;
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  else out(`${DIND_IMAGE} is already here: no pull`);
  // Memory is off in the installation unless --memory; the dind itself gets a ceiling so a runaway cannot take the box with it.
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", opts.memory ? "8g" : "6g", "--network", state.network, "--ip", state.dindIp, "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--label", "vera-connector-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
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

async function loadImages() {
  for (const ref of [servicesImage, headProofImage]) await load(ref);
  // What the compose file pins by tag alone (the head's database and its search) comes from this machine's store when it is here; the dind pulls what it lacks.
  const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
  const refs = [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@") && /mongo|meilisearch/.test(r)))];
  for (const ref of refs) if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
  // Hindsight's image is pinned by digest, which the loop above leaves out; the dind's engine finds a loaded image by that digest, and would otherwise pull 4 GB at the registry's pace.
  const hindsight = opts.memory ? /^\s+image:\s+(ghcr\.io\/vectorize-io\/hindsight\S+)\s*$/m.exec(compose)?.[1] : null;
  if (opts.memory && !hindsight) throw new ProofFailure("deploy/compose/compose.yml names no Hindsight image: the proof has no memory to run");
  if (hindsight) {
    // The engine here lists a digest-pinned image by its digest alone, without the tag the compose file also names.
    const held = hindsight.replace(/:[^@/]+@/, "@");
    if ((await docker(["image", "inspect", held])).code === 0) await load(held);
    else out(`${held} is not on this machine: the dind pulls it`);
  }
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
    "-v", `${ROOT}:${ROOT}`, "-v", "/root/proof:/proof", "-v", "/root/proof/code:/opt/vera/tools/proofs:ro",
    "-e", `HOME=${ROOT}/admin`, "-e", `VERA_SVC_HOME=${ROOT}/home`, "-e", `VERA_ROOT=${ROOT}`, "-e", `VERA_REPO_ROOT=${ROOT}/product`, ...extra,
    servicesImage, ...command];
  return dx(args, { echo });
}

const step = (phase, extraArgs = []) => ["node", "tools/proofs/connector-proof/steps.mjs", phase, "--root", ROOT, "--tenant", TENANT, ...extraArgs];

async function install() {
  heading("3. install.sh from zero on the compose profile, then trimmed to dispatch and Settings (no memory), with four roles");
  await dx(["mkdir", "-p", "/root/proof/code", "/root/proof/evidence", "/root/proof/stub/tls", "/root/proof/stub-log"], { must: true });
  await dx(["chmod", "-R", "777", "/root/proof"], { must: true });
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  // The proofs' code, all of `tools/proofs`, mounted at the same place in the installation's container: the image carries no `tools/`, and the steps import their siblings (`sync-proof/tenant-edit.mjs`),
  // so what runs inside the installation is this checkout's, whatever the image was built from.
  await copyInto(join(REPO, "tools/proofs"), "/root/proof/code");
  await dx(["sh", "-c", "umask 022; mkdir -p /root/secrets"], { must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n`, must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/anthropic-key"], { input: `key-${randomBytes(9).toString("hex")}\n`, must: true });
  const args = ["sh", "/root/install.sh", "--version", tag, "--head-image", headProofImage, "--root", ROOT, "--id", TENANT,
    "--domain", "proof.example.test", "--ingress", "none", "--features", "standard",
    "--anthropic-base-url", "http://127.0.0.1:4410", "--anthropic-api-key-file", "/root/secrets/anthropic-key",
    "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--browser-host", "example.com", "--yes"];
  dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
  const first = await dx([...args, "--skip-up"], { echo: true });
  if (first.code !== 0) throw new ProofFailure(`install.sh --skip-up exited ${first.code}`);
  out("install.sh --skip-up wrote and rendered the installation; nothing was started. Now the tenant file is trimmed and the roles are declared:");
  const trim = await inInstall(step("tenant-trim", opts.memory ? ["--memory"] : []));
  if (trim.code !== 0) throw new ProofFailure("trimming the tenant failed");
  const second = await dx(args, { echo: true });
  if (second.code !== 0) throw new ProofFailure(`install.sh exited ${second.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does)");
}

// ---- the stand-ins --------------------------------------------------------------------------------------------------------------------

const stubLog = async () => (await dx(["cat", "/root/proof/stub-log/requests.jsonl"])).stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));

/**
 * Puts the stand-ins' addresses on the dind's loopback, their names in its hosts file, starts the stand-in on the host network and restarts the two containers that read the hosts file at start
 * (the head and the Settings service run on the host network, which docker's DNS does not serve).
 */
async function startStub(pki) {
  heading(`4. the MCP stand-ins: ${PUBLIC_ADDRESS} (public-looking) and ${PRIVATE_ADDRESS} (private) on the dind's loopback, names in its hosts`);
  // The address guard (`src/services/websearch/url-guard.mjs`) is asked before anything relies on it.
  if (!isPublicAddress(PUBLIC_ADDRESS) || isPublicAddress(PRIVATE_ADDRESS)) throw new ProofFailure(`the connector address guard does not judge ${PUBLIC_ADDRESS} public and ${PRIVATE_ADDRESS} private`);
  out(`the connector address guard: ${PUBLIC_ADDRESS} is public, ${PRIVATE_ADDRESS} is refused (isPublicAddress)`);
  for (const address of [PUBLIC_ADDRESS, PRIVATE_ADDRESS]) await dx(["ip", "addr", "add", `${address}/32`, "dev", "lo"], { must: true });
  await dx(["sh", "-c", `echo "${PUBLIC_ADDRESS} ${[OAUTH_HOST, KEY_HOST, OAUTH_ENTRY_HOST].join(" ")}" >> /etc/hosts; echo "${PRIVATE_ADDRESS} ${PRIVATE_HOST}" >> /etc/hosts`], { must: true });
  const config = {
    tls: { cert: "/stub/tls/server.crt", key: "/stub/tls/server.key" },
    listen: [{ address: PUBLIC_ADDRESS, port: 443 }, { address: PRIVATE_ADDRESS, port: 443 }],
    oauthHost: OAUTH_HOST,
    aliases: { [PRIVATE_HOST]: "oauth", [OAUTH_ENTRY_HOST]: "oauth" },
    mcpPaths: OAUTH_ENTRY_PATH === "/mcp" ? {} : { [OAUTH_ENTRY_HOST]: OAUTH_ENTRY_PATH },
    keyServer: { host: KEY_HOST, path: KEY_PATH, header: KEY.auth.header, scheme: KEY.auth.scheme, checkTool: KEY.check.tool, checkItems: 3 },
    keyFile: "/stub/key",
    logFile: "/stub-log/requests.jsonl",
  };
  const ctx = stageDir("stub");
  mkdirSync(join(ctx, "tls"));
  cpSync(join(pki, "server.crt"), join(ctx, "tls", "server.crt"));
  cpSync(join(pki, "server.key"), join(ctx, "tls", "server.key"));
  cpSync(join(REPO, "tools/proofs/connector-proof/stub-mcp.mjs"), join(ctx, "stub-mcp.mjs"));
  writeFileSync(join(ctx, "config.json"), JSON.stringify(config, null, 2));
  await copyInto(ctx, "/root/proof/stub");
  await dx(["sh", "-c", "umask 022; cat > /root/proof/stub/key"], { input: `${state.key}\n`, must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/proof/key"], { input: `${state.key}\n`, must: true });
  await dx(["chmod", "-R", "a+rX", "/root/proof/stub"], { must: true });
  // Root in the container: it binds port 443. It is the services image, so the proof's own stand-in is the only thing in it that is not the product's.
  await dx(["docker", "run", "-d", "--name", STUB, "--network", "host", "--user", "0:0", "--init", "-v", "/root/proof/stub:/stub:ro", "-v", "/root/proof/stub-log:/stub-log", "-e", "STUB_CONFIG=/stub/config.json", servicesImage, "node", "/stub/stub-mcp.mjs"], { must: true });
  for (let i = 0; i < 30; i += 1) {
    const logs = await dx(["docker", "logs", STUB]);
    if (/stub-mcp listens on/.test(logs.stdout + logs.stderr)) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 29) throw new ProofFailure(`the stand-in did not start: ${logs.stdout}${logs.stderr}`);
  }
  out(`the stand-in listens on ${config.listen.map((l) => `${l.address}:${l.port}`).join(" and ")}; OAuth site ${OAUTH_HOST}, the OAuth entry's host ${OAUTH_ENTRY_HOST}${OAUTH_ENTRY_PATH}, key site ${KEY_HOST}${KEY_PATH} (${KEY.auth.header}: ${KEY.auth.scheme} <key>); the key was written from stdin to its file and to the proof's`);
  await dx(["docker", "restart", "vera-settings", HEAD], { must: true });
  await until("the head answers after its restart", async () => (await dx(["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3080/health"])).code === 0, 240_000, 3000);
  await new Promise((r) => setTimeout(r, 6000));
  const probe = async (label, argv) => {
    const r = await dx(argv);
    out(`${label}: ${(r.stdout + r.stderr).trim().replace(/\s+/g, " ").slice(0, 200)}`);
    return r;
  };
  const js = (name2) => `fetch("https://${name2}/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream"},body:"{}"}).then((r)=>console.log("HTTP "+r.status+" "+(r.headers.get("www-authenticate")||"")),(e)=>console.log("ERROR "+(e.cause?.code??e.message)))`;
  await probe("the Settings container (Node, NODE_EXTRA_CA_CERTS) -> the OAuth site without a credential", ["docker", "exec", "vera-settings", "node", "-e", js(OAUTH_HOST)]);
  await probe("the head container (Node, NODE_EXTRA_CA_CERTS) -> the OAuth site without a credential", ["docker", "exec", HEAD, "node", "-e", js(OAUTH_HOST)]);
  const keyProbe = await probe(`the head container -> the key site (${KEY_HOST}${KEY_PATH}) without a key`, ["docker", "exec", HEAD, "node", "-e", js(KEY_HOST).replace(`/mcp"`, `${KEY_PATH}"`)]);
  if (!/HTTP 401/.test(keyProbe.stdout)) throw new ProofFailure("the head does not reach the key site: the throwaway CA or the hosts file did not take");
  state.stubOffset = (await stubLog()).length;
  const doctor = await inInstall(["node", "src/cli/bin/veractl.mjs", "doctor", "--tenant", TENANT, "--compose", `${ROOT}/product/deploy/compose/compose.yml`], { docker: true });
  if (doctor.code !== 0) throw new ProofFailure(`doctor --compose exited ${doctor.code}`);
}

async function until(what, fn, timeoutMs, everyMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() >= deadline) throw new ProofFailure(`${what}: not after ${Math.round(timeoutMs / 1000)} s`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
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
  const { tenantStorage, installationTenantId } = require('@librechat/data-schemas');
  if (installationTenantId()) tenantStorage.enterWith({ tenantId: installationTenantId() });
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

/** The three people who add connectors get an account in the head (an ordinary user, a password nobody keeps) and a session each; the steps use the access tokens. */
async function mintSessions() {
  heading("4b. head accounts and sessions for the three people who add connectors");
  const people = ["custom", "supported", "keyholder"].map((p) => PEOPLE[p].email);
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

const siteWord = (e) => (e.host === KEY_HOST ? `key site` : e.host === OAUTH_ENTRY_HOST ? `${OAUTH_ENTRY.id} site` : e.host === PRIVATE_HOST ? "private name" : "OAuth site");

/** Prints what the stand-in saw since the last call, one line per request: never a credential, only its class. */
async function showStubLog(title, filter = () => true) {
  const all = await stubLog();
  const fresh = all.slice(state.stubOffset).filter((e) => e.kind !== "tcp");
  state.stubOffset = all.length;
  const shown = fresh.filter(filter);
  out(`the stand-in's log, ${title}: ${fresh.length} requests${shown.length === fresh.length ? "" : `, ${shown.length} shown`}`);
  for (const e of shown) {
    const what = e.kind === "mcp" ? `${siteWord(e)} ${e.method} ${e.path}${e.rpc ? ` ${e.rpc}` : ""}${e.tool ? ` ${e.tool}${e.write ? " (a write)" : ""}` : ""}: credential ${e.credential} -> ${e.status}` : e.kind === "oauth" ? `${siteWord(e)} ${e.step}${e.redirectUris ? ` (redirect ${e.redirectUris.map((u) => new URL(u).pathname).join(", ")}, ${e.authMethod})` : ""}: ${e.outcome}${e.status ? ` -> ${e.status}` : ""}` : `${e.kind} ${e.host ?? ""} ${e.path ?? ""} -> ${e.status}`;
    out(`  stub| ${what}`);
  }
  return { fresh, shown };
}

const count = (entries, test) => entries.filter(test).length;

// ---- what the proof checks outside the steps -------------------------------------------------------------------------------------------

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
  const r = await inInstall(step(phase));
  if (r.code !== 0) throw new ProofFailure(`the ${phase} steps failed`);
};

const needSessions = async () => {
  if (!state.minted) await mintSessions();
};

async function phaseCapability() {
  await stepRun("capability");
  const { fresh } = await showStubLog("after the doors");
  if (count(fresh, (e) => e.host === KEY_HOST && e.credential === "wrong") === 0) throw new ProofFailure("the stand-in never saw the wrong key the supported person's test sent");
  if (count(fresh, (e) => e.host === KEY_HOST && e.credential === "ok") > 0) throw new ProofFailure("the key site was reached with the right key before anyone typed it");
}

async function phaseDiscover() {
  await stepRun("discover");
  const { fresh } = await showStubLog("after the discoveries");
  const all = await stubLog();
  const touched = all.filter((e) => e.kind === "tcp" && e.local === PRIVATE_ADDRESS).length + all.filter((e) => e.host === PRIVATE_HOST || e.host === PRIVATE_ADDRESS).length;
  out(`connections to ${PRIVATE_ADDRESS} (where ${PRIVATE_HOST} points, and where the stand-in listens too), and requests for that name: ${touched}`);
  if (touched > 0) throw new ProofFailure(`the stand-in was reached on the private address ${touched} times: the guard did not stop the service`);
  const oauth = fresh.filter((e) => e.host === OAUTH_HOST);
  if (count(oauth, (e) => e.kind === "mcp" && e.credential === "none" && e.status === 401) === 0) throw new ProofFailure("the OAuth site never answered a 401 to the probe");
  if (count(oauth, (e) => e.step === "resource_metadata") === 0 || count(oauth, (e) => e.step === "authorization_server_metadata") === 0) throw new ProofFailure("the probe did not read the protected resource metadata and the authorization server's");
  const keyed = fresh.filter((e) => e.host === KEY_HOST && e.kind === "mcp");
  out(`the key site was asked with credential none ${count(keyed, (e) => e.credential === "none")}, wrong ${count(keyed, (e) => e.credential === "wrong")}, ok ${count(keyed, (e) => e.credential === "ok")} times`);
  if (count(keyed, (e) => e.credential === "wrong") === 0 || count(keyed, (e) => e.credential === "ok") === 0) throw new ProofFailure("the discovery did not try a wrong key and the right one against the key site");
}

async function phaseOauth() {
  await needSessions();
  await stepRun("oauth");
  const { fresh } = await showStubLog("after the addition and the sign-in");
  const registered = fresh.find((e) => e.step === "register" && e.outcome === "ok");
  if (!registered) throw new ProofFailure("the head never registered a client with the stand-in (dynamic client registration)");
  const redirect = new URL(registered.redirectUris[0]);
  out(`the head registered a client by dynamic registration: redirect address ${redirect.pathname} (the head's own callback for ${NOTES}), token endpoint authentication ${registered.authMethod}`);
  if (redirect.pathname !== `/api/mcp/${NOTES}/oauth/callback`) throw new ProofFailure(`the redirect address registered is ${redirect.pathname}`);
  if (count(fresh, (e) => e.step === "authorize" && e.outcome === "ok") === 0) throw new ProofFailure("the authorization endpoint never approved a request");
  if (count(fresh, (e) => e.step === "token" && e.outcome === "ok") === 0) throw new ProofFailure("the token endpoint never issued a token (the head's code exchange with PKCE)");
  const refused = fresh.filter((e) => e.kind === "oauth" && e.outcome !== "ok" && e.step !== undefined);
  out(`requests the stand-in's strict side refused during the sign-in: ${refused.length}${refused.length > 0 ? ` (${refused.map((e) => `${e.step}: ${e.outcome}`).join(", ")})` : ""}`);
  if (count(fresh, (e) => e.kind === "mcp" && e.credential === "ok" && e.rpc === "tools/list") === 0) throw new ProofFailure("the head never listed the tools with the access token");
}

/** The head's own decision function (the SDK's `createToolPolicyHook`, the same package the head runs), asked about each tool of the stand-in under the policy the head loaded. */
async function policyDecisions() {
  const policy = (await dx(["cat", "/root/proof/policy.json"], { must: true })).stdout;
  const code = `
const { createToolPolicyHook } = await import('@librechat/agents');
let text = ''; for await (const c of process.stdin) text += c;
const { policy, server, free, asks } = JSON.parse(text);
const hook = createToolPolicyHook({ mode: policy.mode, allow: policy.allow, ask: policy.ask, deny: policy.deny, reason: policy.reason });
const out = {};
for (const tool of [...free, ...asks]) out[tool] = (await hook({ toolName: tool + '_mcp_' + server })).decision;
console.log('DECISIONS:' + JSON.stringify(out));`;
  const r = await dx(["docker", "exec", "-i", "-w", "/app/api", HEAD, "node", "--input-type=module", "-e", code], { input: policy });
  const line = r.stdout.split("\n").find((l) => l.startsWith("DECISIONS:"));
  if (!line) throw new ProofFailure(`the head's policy function gave no decision: ${(r.stdout + r.stderr).trim().split("\n").slice(-4).join(" | ")}`);
  return { decisions: JSON.parse(line.slice(10)), policy: JSON.parse(policy) };
}

async function phaseTools() {
  await needSessions();
  await stepRun("tools");
  const { fresh } = await showStubLog("after the checks, the classification and the calls");
  const { decisions, policy } = await policyDecisions();
  out(`the head's own policy function (createToolPolicyHook of @librechat/agents, run inside ${HEAD}) on the rendered endpoints.agents.toolApproval, for each tool name as the agent sees it:`);
  for (const [tool, decision] of Object.entries(decisions)) out(`  ${tool}_mcp_${policy.server} -> ${decision}`);
  for (const tool of policy.free) if (decisions[tool] !== "allow") throw new ProofFailure(`${tool} is not allowed freely: ${decisions[tool]}`);
  for (const tool of policy.asks) if (decisions[tool] !== "ask") throw new ProofFailure(`${tool} does not ask: ${decisions[tool]}`);
  const calls = fresh.filter((e) => e.rpc === "tools/call");
  out(`tools the stand-in was ever asked to run, since the sign-in: ${calls.map((e) => `${e.tool} (${e.credential})`).join(", ") || "none"}`);
  const writes = calls.filter((e) => ["create_note", "delete_note"].includes(e.tool));
  if (writes.length > 0) throw new ProofFailure(`a write tool was called: ${writes.map((e) => e.tool).join(", ")}`);
  if (count(calls, (e) => e.tool === "list_notes" && e.credential === "ok") === 0 || count(calls, (e) => e.tool === "get_note" && e.credential === "ok") === 0) throw new ProofFailure("the check route did not run the two read tools");
  const everWritten = (await stubLog()).filter((e) => e.rpc === "tools/call" && e.write === true);
  out(`over the whole run, calls to a tool the stand-in marks as a write (create_note, delete_note): ${everWritten.length}`);
  if (everWritten.length > 0) throw new ProofFailure("a write was called during the run");
  out("what proves 'asks': the rendered configuration and the head's own policy function on it (above), and the check route's refusal of each write before any connection is made (400 tool_not_free, in the steps). A real agent turn was NOT driven: it needs a model, and the double of docs/develop/evals-model-double.md answers the det tier's own servers; pointing it at this tenant's gateway, its agents and the approval card's resume route is a larger piece of work than this proof.");
}

async function phaseCatalog() {
  await needSessions();
  await stepRun("catalog");
  const { fresh } = await showStubLog("after the catalog connector");
  const keyed = fresh.filter((e) => e.host === KEY_HOST && e.kind === "mcp");
  out(`the key site saw credential none ${count(keyed, (e) => e.credential === "none")}, wrong ${count(keyed, (e) => e.credential === "wrong")}, ok ${count(keyed, (e) => e.credential === "ok")} requests`);
  if (count(keyed, (e) => e.credential === "wrong") === 0) throw new ProofFailure("the wrong key was never tried");
  const called = keyed.filter((e) => e.rpc === "tools/call");
  if (count(called, (e) => e.tool === KEY.check.tool && e.credential === "ok") < 2) throw new ProofFailure(`the check tool ${KEY.check.tool} was not called by the head as each person (${called.length} calls)`);
  if (count(called, (e) => e.tool === "proof_write_item") > 0) throw new ProofFailure("the key site's write tool was called");
}

async function phaseRefusals() {
  await needSessions();
  await stepRun("refusals");
  const { fresh } = await showStubLog("during the refusals");
  const calls = fresh.filter((e) => e.kind === "mcp" && e.rpc === "tools/call");
  if (calls.length > 0) throw new ProofFailure("a refused change caused a call to a connector");
}

async function phaseEvidence() {
  await needSessions();
  heading("6. where the key is");
  const sweepHome = `find ${ROOT}/home -type f -print0 | xargs -0 -r grep -lF -f /root/proof/key 2>/dev/null`;
  const sweepAdmin = `find ${ROOT}/admin \\( -path '*/overlay' -o -path '*/vera/data' -o -path '*/tenants/*/build' \\) -prune -o -type f -print0 | xargs -0 -r grep -lF -f /root/proof/key 2>/dev/null`;
  const sweep = `{ ${sweepHome}; ${sweepAdmin}; }`;
  await dx(["sh", "-c", `rm -f /root/proof/sweep.log /root/proof/canary.log; ${sweep} > /root/proof/sweep.log; true`]);
  // A positive control: a file made now that holds the key must be found by the same command (a sweep that finds nothing proves nothing until it is shown to find something).
  await dx(["sh", "-c", `umask 022; cp /root/proof/key ${ROOT}/home/proof-canary.txt; ${sweep} > /root/proof/canary.log; rm -f ${ROOT}/home/proof-canary.txt; true`]);
  const ids = (await dx(["docker", "ps", "-aq"], { must: true })).stdout.split("\n").filter(Boolean);
  await dx(["sh", "-c", `docker inspect ${ids.join(" ")} > /root/proof/evidence/inspect.json`], { must: true });
  await dx(["sh", "-c", `rm -rf /root/proof/evidence/logs; mkdir -p /root/proof/evidence/logs; for n in $(docker ps -a --format '{{.Names}}'); do docker logs "$n" > "/root/proof/evidence/logs/$n.log" 2>&1; done`], { must: true });
  out(`collected: docker inspect of ${ids.length} containers (the stand-in and the head included), docker logs of each, a sweep of the install root`);
  const r = await inInstall(["node", "tools/proofs/connector-proof/evidence.mjs", "--root", ROOT, "--tenant", TENANT]);
  if (r.code !== 0) throw new ProofFailure("the key is in a place it should not be");
  const answers = await inInstall(step("answers"));
  if (answers.code !== 0) throw new ProofFailure("the key appeared in an answer of the routes");
  // The stand-in itself: it was handed the key to judge, and holds it in its own file (the file the proof gave it) and nowhere else.
  const stub = (await dx(["sh", "-c", "grep -cF -f /root/proof/key /root/proof/stub-log/requests.jsonl; true"])).stdout.trim();
  out(`the stand-in's own request log, occurrences of the key: ${stub} (the stand-in never writes it)`);
  if (stub !== "0") throw new ProofFailure("the stand-in's log holds the key");
}

/** Memory on: doctor, run as `install.sh` runs it, has the row of the metadata address and it passes (Hindsight's container, on its own bridge, gets no answer from the address). */
async function phaseMemory() {
  const doctor = await inInstall(["node", "src/cli/bin/veractl.mjs", "doctor", "--tenant", TENANT, "--compose", `${ROOT}/product/deploy/compose/compose.yml`], { docker: true });
  const row = /^\s*(metadata address from a bridge container): (\w+)(?: \((.*)\))?\s*$/m.exec(doctor.stdout + doctor.stderr);
  if (!row) throw new ProofFailure("doctor printed no row for the metadata address: memory is not running in this installation");
  out(`doctor: ${row[1]}: ${row[2]}${row[3] ? ` (${row[3]})` : ""}`);
  if (row[2] !== "pass") throw new ProofFailure(`the row "${row[1]}" is ${row[2]}, not pass`);
  if (doctor.code !== 0) throw new ProofFailure(`doctor exited ${doctor.code}`);
}

const PHASE_FN = { memory: phaseMemory, capability: phaseCapability, discover: phaseDiscover, oauth: phaseOauth, tools: phaseTools, catalog: phaseCatalog, refusals: phaseRefusals, evidence: phaseEvidence };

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
  for (const c of [STUB, "vera-settings", HEAD]) {
    const logs = await dx(["docker", "logs", "--tail", "25", c]);
    out(`--- ${c}\n${(logs.stdout + logs.stderr).trim()}`);
  }
  const failed = await dx(["sh", "-c", `ls -t ${ROOT}/admin/.local/state/vera/${TENANT}/settings/jobs 2>/dev/null | head -2`]);
  for (const f of failed.stdout.split("\n").filter(Boolean)) {
    const job = await dx(["cat", `${ROOT}/admin/.local/state/vera/${TENANT}/settings/jobs/${f}`]);
    out(`--- job ${f}\n${job.stdout.slice(0, 2500)}`);
  }
}

async function main() {
  const headImage = opts["head-image"] ?? defaultBaseImage(REPO);
  // Made now and given to the stand-in alone: the shape of a personal access token (a prefix, 36 characters), never a literal of this file.
  state.key = `${["ghp", randomBytes(18).toString("hex")].join("_")}`;
  out(`connector proof ${runId}: head ${headImage}, product ${tag}, phases ${phases.join(",")}`);
  out(`the catalog's first key entry is ${KEY.id} (${KEY.url}); its first OAuth entry is ${OAUTH_ENTRY.id} (${OAUTH_ENTRY.url})`);
  if (opts.attach) {
    if (!opts.tag || !opts["reuse-images"] || !opts.only) throw new ProofFailure("--attach needs --tag, --reuse-images and --only");
    opts.keep = true;
    state.dind = true;
    const net = JSON.parse((await docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", name], { must: true })).stdout);
    state.network = Object.keys(net)[0];
    dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
    state.key = (await dx(["cat", "/root/proof/key"], { must: true })).stdout.trim();
    state.stubOffset = (await stubLog()).length;
    await copyInto(join(REPO, "tools/proofs"), "/root/proof/code");
    out(`attached to ${name}; the stand-in's log holds ${state.stubOffset} entries already`);
  } else {
    const pki = await makePki();
    await buildImages(pki, headImage);
    await startDind();
    heading("2b. the images");
    await loadImages();
    await install();
    await startStub(pki);
  }
  heading("5. what the people who add connectors do");
  const labels = {
    capability: "i. the doors: each person is refused what belongs to the other addition",
    discover: "ii. discover: oauth_dcr with tools not listable, a private address refused and never reached, a key site",
    oauth: "iii. the OAuth stand-in added by its address, applied, and the person signed in through the head",
    tools: "iv-v. the check lists 4 tools and is recorded; classified; the writes ask and were never called",
    catalog: "vi. a catalog connector with a key: refused key, accepted key, added, applied, checked as the person",
    refusals: "vii. an address with add_supported only, a catalog connector with add_custom only, an edit of an existing connector",
    evidence: "the key appears nowhere it should not",
    memory: "memory on: doctor's row 'metadata address from a bridge container' passes",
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
