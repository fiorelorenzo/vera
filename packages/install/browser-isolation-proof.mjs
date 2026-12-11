#!/usr/bin/env node
// LOR-777: one person's browser profiles, unreachable from another person's agents, proven in a Docker-in-Docker host.
//
//   deploy/install/browser-isolation-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// In the dind (memory off, no head, no database: only what a browser needs): the browser image, two people's browsers started by the real container harness
// (`packages/harness-container`), the second person's screen held open by a handoff, and three workers of the first person (the confinement `agent-container.mjs` gives a
// dispatched worker: no capability, read-only root, uid 1000), one per network a worker could be on, told the second person's port and given the first person's own bearer and
// the master secret on top. `browser-isolation-proof/attack.mjs` is what the workers run, `inner.mjs` what judges the answers.
//
// What is the product: the browser image built from this checkout (`deploy/browser-container`: the front, the egress sidecar), `packages/harness-container`, the confinement flags.
// What is not: the compose install around it (the head, the services) and the agents' network's own definition, which here is a bridge with the compose file's subnet.
//
// Options:
//   --browser-image <ref>    the browser image to prove (default: built from this checkout as assistant-browser:lor777-<id>, removed afterwards)
//   --worker-image <ref>     the image the workers run, any with node (default assistant-services:cut, the services image)
//   --only proxy             run only the check that the egress sidecar's proxy port cuts a peer that is not its browser
//   --keep                   leave the dind running at the end (named in the last line); remove it with `docker rm -fv <name>`
//   --log <file>             also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, readdirSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HERE = dirname(fileURLToPath(import.meta.url));
const WATCHDOG_MIN = 30;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l, i) => i > 0 && l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({ options: { "browser-image": { type: "string" }, "worker-image": { type: "string", default: "assistant-services:cut" }, keep: { type: "boolean", default: false }, only: { type: "string" }, log: { type: "string" } } });
const runId = randomBytes(4).toString("hex");
const name = `browseriso-${runId}`;
const network = `${name}-net`;
const logFile = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;
const out = (line = "") => {
  process.stdout.write(`${line}\n`);
  logFile?.write(`${line}\n`);
};

function run(cmd, args, { must = false, echo = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => {
      stdout += c;
      if (echo) process.stdout.write(c), logFile?.write(c);
    });
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => {
      if (must && code !== 0) reject(new Error(`${cmd} ${args.slice(0, 5).join(" ")} exited ${code}: ${(stderr || stdout).trim().split("\n").slice(-5).join(" | ")}`));
      else resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}
const docker = (args, o) => run("docker", args, o);
const dx = (args, o) => run("docker", ["exec", name, ...args], o);

const state = { dind: false, network: false, builtImage: null };

async function cleanup() {
  if (opts.keep && state.dind) out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name} && docker network rm ${network}`);
  else {
    if (state.dind) await docker(["rm", "-fv", name]);
    if (state.network) await docker(["network", "rm", network]);
  }
  if (state.builtImage) await docker(["image", "rm", state.builtImage]);
}

async function main() {
  const browserImage = opts["browser-image"] ?? `assistant-browser:lor777-${runId}`;
  if (!opts["browser-image"]) {
    out(`building ${browserImage} from deploy/browser-container (cached layers make this quick)`);
    await docker(["build", "-q", "-t", browserImage, join(REPO, "deploy/browser-container")], { must: true });
    state.builtImage = browserImage;
  }
  for (const ref of [browserImage, opts["worker-image"]]) await docker(["image", "inspect", ref], { must: true });

  // The dind: its own network, no bind mount, a memory ceiling so a runaway cannot take the box with it.
  let subnet;
  for (let i = 0; i < 40 && !subnet; i += 1) {
    const third = 100 + Math.floor(Math.random() * 150);
    if ((await docker(["network", "create", network, "--subnet", `192.168.${third}.0/24`])).code === 0) subnet = third;
  }
  if (!subnet) throw new Error("no free 192.168.x.0/24 for the dind's network");
  state.network = true;
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "6g", "--network", network, "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i += 1) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 59) throw new Error("the dind's engine did not answer in 60 s");
  }
  out(`the dind ${name}: engine ${(await dx(["docker", "info", "--format", "{{.ServerVersion}}"], { must: true })).stdout.trim()}, memory off in the installation (no Hindsight, no head)`);

  for (const ref of [browserImage, opts["worker-image"]]) {
    const t0 = Date.now();
    await run("sh", ["-c", 'docker save "$1" | docker exec -i "$2" docker load', "sh", ref, name], { must: true });
    out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s)`);
  }
  // The proof's own files, and the source files of the harness it runs, copied into the dind's filesystem (not bind-mounted from this machine) and laid over the services image's copy of
  // the same files one by one: the packages' `node_modules` (symlinks into this checkout's store) stays the image's own.
  const overlay = [];
  for (const dir of ["packages/harness-container", "packages/harness"]) {
    for (const file of readdirSync(join(REPO, dir)).filter((f) => f.endsWith(".mjs") && !/\.(test|fixture)\.mjs$/.test(f))) overlay.push([join(REPO, dir, file), `/proof/pkg/${dir.split("/")[1]}/${file}`, `/opt/assistant/${dir}/${file}`]);
  }
  await dx(["mkdir", "-p", "/proof/pkg/harness-container", "/proof/pkg/harness"], { must: true });
  await run("sh", ["-c", 'tar -C "$1" -c . | docker exec -i "$2" tar -x -C /proof', "sh", join(HERE, "browser-isolation-proof"), name], { must: true });
  for (const [from, to] of overlay) await docker(["cp", from, `${name}:${to}`], { must: true });
  out("");
  const inner = await run(
    "docker",
    ["exec", name, "docker", "run", "--rm", "--network", "host", "--user", "0", "-w", "/opt/assistant", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", "/proof:/proof:ro",
      ...overlay.flatMap(([, copy, target]) => ["-v", `${copy}:${target}:ro`]),
      "-e", `PROOF_ONLY=${opts.only ?? ""}`, "-e", `PROOF_BROWSER_IMAGE=${browserImage}`, "-e", `PROOF_WORKER_IMAGE=${opts["worker-image"]}`, "--entrypoint", "node", opts["worker-image"], "/proof/inner.mjs"],
    { echo: true },
  );
  if (inner.stderr.trim()) out(inner.stderr.trim().split("\n").slice(-8).join("\n"));
  const leftovers = (await dx(["docker", "ps", "-a", "--format", "{{.Names}}"])).stdout.trim();
  out(`\ncontainers left in the dind after the run: ${leftovers || "none"}`);
  if (inner.code !== 0) throw new Error("the proof failed");
}

const watchdog = setTimeout(async () => {
  out(`watchdog: the proof ran for ${WATCHDOG_MIN} minutes; cleaning up`);
  await cleanup();
  process.exit(3);
}, WATCHDOG_MIN * 60_000);
watchdog.unref();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => cleanup().finally(() => process.exit(130)));

let code = 0;
try {
  await main();
} catch (err) {
  out(`FAILED: ${err.message}`);
  code = 1;
}
await cleanup();
process.exit(code);
