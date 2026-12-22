#!/usr/bin/env node
// The container matrix of delegated runs, on whatever machine it is started on: each check in the runner image, in both postures, with the time it took and the most memory
// its container held. What a run reaches outside (leases, a git server, the machine relay) is a throwaway double (`double.mjs`), so no credential of an installation is used.
//
//   docker build -t vera-runner-proof-image -f deploy/runner/Dockerfile .
//   docker build --target chrome -t vera-runner-proof-chrome -f deploy/runner/Dockerfile .
//   node deploy/runner/matrix/matrix.mjs --repo <a checkout of Vera to run the host suite in> [--only suite,testcontainers,chrome,relay,push] [--posture strict|nested]
//
// Every container, volume and network it makes is named `vera-runner-proof-*` and is removed at the end. It needs Docker (Docker Desktop, OrbStack or Colima on a Mac),
// no `--privileged` and no socket of the host inside any container.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
const PREFIX = "vera-runner-proof";
const NETWORK = `${PREFIX}-net`;
const DOUBLE = `${PREFIX}-double`;
const RELAY = `http://${DOUBLE}:8080`;

const { values: options } = parseArgs({
  options: {
    repo: { type: "string" },
    image: { type: "string", default: `${PREFIX}-image` },
    "chrome-image": { type: "string", default: `${PREFIX}-chrome` },
    only: { type: "string" },
    posture: { type: "string" },
    memory: { type: "string", default: "6g" },
    // The CPUs a check may use (`docker run --cpuset-cpus`), for a machine that has other work: `0-2`.
    cpus: { type: "string" },
  },
});

/** What both postures share: the run container's shape. A read-only root, the run's worktree and caches the only places that last. */
const SHAPE = ["--user", "1000:1000", "--read-only", "--pids-limit", "8192", "--shm-size", "1g", "--cpu-shares", "256", "--tmpfs", "/tmp:exec,size=8g", "--tmpfs", "/var/tmp:exec,size=2g", "--tmpfs", "/home/node:exec,uid=1000,gid=1000,size=1g"];
const POSTURES = {
  strict: ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
  // `/dev/fuse` for the layers of a nested container, `/dev/net/tun` for its network.
  nested: ["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined", "--security-opt", "systempaths=unconfined", "--device", "/dev/fuse", "--device", "/dev/net/tun", "--mount", `type=volume,src=${PREFIX}-containers,dst=/home/node/.local/share/containers`],
};

const CHECKS = {
  suite: {
    title: "Vera host test suite",
    repo: true,
    timeout: 3600,
    script: "cd /work && pnpm install --frozen-lockfile --prefer-offline --reporter=silent && $([ "$MATRIX_CARD" = nested ] && echo vera-nested) pnpm test > /tmp/suite.log 2>&1; status=$?; grep -E '^ℹ (tests|pass|fail|skipped|cancelled) ' /tmp/suite.log; grep -E '^✖' /tmp/suite.log | sort -u | head -20; exit $status",
    summary: (out) => [...out.matchAll(/^ℹ (tests|pass|fail|skipped) (\d+)/gm)].map((m) => `${m[2]} ${m[1]}`).join(", "),
  },
  testcontainers: {
    title: "testcontainers (Postgres 17)",
    timeout: 900,
    script: "cp -r /matrix/testcontainers /tmp/tc && cd /tmp/tc && npm install --no-audit --no-fund --loglevel=error && vera-nested node --test postgres.spec.mjs",
    summary: (out) => /duration_ms (\d+)/.exec(out)?.[1] && `test ${Math.round(Number(/duration_ms (\d+)/.exec(out)[1]) / 1000)} s`,
  },
  chrome: {
    title: "headless Chromium screenshot",
    chrome: true,
    timeout: 300,
    script: `"$CHROME_BIN" --headless=new --no-sandbox --disable-gpu --window-size=1200,800 --screenshot=/tmp/shot.png "data:text/html,<h1>Vera</h1><p>the matrix</p>" 2> /tmp/chrome.log; node -e 'const b = require("fs").readFileSync("/tmp/shot.png"); if (b.readUInt32BE(16) !== 1200 || b.length < 2000) process.exit(1); console.log("screenshot " + b.readUInt32BE(16) + "x" + b.readUInt32BE(20) + ", " + b.length + " bytes")'`,
    summary: (out) => /screenshot [^\n]*/.exec(out)?.[0],
  },
  relay: {
    title: "web search and memory through the relay (double), internet",
    timeout: 120,
    script: "node /matrix/relay-client.mjs",
    summary: (out) => /the public internet answers \d+/.exec(out)?.[0],
  },
  push: {
    title: "leased git push (double)",
    timeout: 120,
    script: `cd /tmp && export GIT_AUTHOR_NAME=run GIT_AUTHOR_EMAIL=run@example.com GIT_COMMITTER_NAME=run GIT_COMMITTER_EMAIL=run@example.com \\
      && git clone -q -c credential.helper= -c "credential.helper=!vera-lease git-credential --host ${new URL(RELAY).host} git-push" ${RELAY}/git/repo.git repo \\
      && cd repo && git checkout -q -b "card/$MATRIX_CARD" && echo change >> README.md && git commit -qam change && git push -q origin "card/$MATRIX_CARD" && git ls-remote --heads origin "card/$MATRIX_CARD" | wc -l`,
    summary: (out) => (/^\s*1$/m.test(out) ? "branch on the remote" : undefined),
  },
};

function docker(args, { quiet = false } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8" });
  if (r.status !== 0 && !quiet) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Runs one container to its end, killing it at `timeout` seconds; resolves with its status and output. */
function runContainer(name, args, timeout) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn("docker", ["run", "--rm", "--name", name, ...args]);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => docker(["kill", name], { quiet: true }), timeout * 1000);
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, out, seconds: (Date.now() - started) / 1000 });
    });
  });
}

const firstError = (out) => out.split("\n").map((line) => line.trim()).find((line) => /error|denied|not permitted|cannot|failed|✖/i.test(line))?.slice(0, 160) ?? out.trim().split("\n").at(-1)?.slice(0, 160);

async function main() {
  const only = options.only?.split(",") ?? Object.keys(CHECKS);
  const postures = options.posture ? [options.posture] : Object.keys(POSTURES);
  if (only.includes("suite") && !options.repo) throw new Error("--repo <checkout of Vera> is needed for the host suite");
  const runKey = randomUUID();
  const scratch = mkdtempSync(join(tmpdir(), `${PREFIX}-`));
  const rows = [];
  const cleanup = () => {
    docker(["rm", "-f", DOUBLE, ...postures.flatMap((p) => Object.keys(CHECKS).map((c) => `${PREFIX}-${p}-${c}`))], { quiet: true });
    docker(["volume", "rm", `${PREFIX}-containers`, `${PREFIX}-pnpm`], { quiet: true });
    docker(["network", "rm", NETWORK], { quiet: true });
    rmSync(scratch, { recursive: true, force: true });
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  cleanup();
  try {
    docker(["network", "create", NETWORK]);
    docker(["run", "-d", "--name", DOUBLE, "--network", NETWORK, "-e", `MATRIX_RUN_KEY=${runKey}`, "-v", `${HERE}:/matrix:ro`, options.image, "node", "/matrix/double.mjs"]);
    for (let tries = 0; !docker(["logs", DOUBLE]).includes("double ready"); tries++) {
      if (tries > 100) throw new Error("the double did not start");
      spawnSync("sleep", ["0.2"]);
    }
    for (const posture of postures) {
      for (const name of only) {
        const check = CHECKS[name];
        if (!check) throw new Error(`no such check: ${name}`);
        const mounts = ["-v", `${HERE}:/matrix:ro`, "--mount", `type=volume,src=${PREFIX}-pnpm,dst=/cache`];
        if (check.repo) {
          // A clone per posture: a real git directory (a worktree's `.git` points outside the container), and one run's node_modules are not the other's.
          const work = join(scratch, `${posture}-work`);
          const clone = spawnSync("git", ["clone", "--quiet", resolve(options.repo), work], { encoding: "utf8" });
          if (clone.status !== 0) throw new Error(`git clone of ${options.repo}: ${clone.stderr.trim()}`);
          mounts.push("-v", `${work}:/work`);
        }
        const env = ["-e", `MATRIX_RUN_KEY=${runKey}`, "-e", `MATRIX_RELAY=${RELAY}`, "-e", `MATRIX_CARD=${posture}`, "-e", `VERA_RUN_CHANNEL=${RELAY}`, "-e", `VERA_RUN_KEY=${runKey}`, "-e", "npm_config_store_dir=/cache/pnpm", "-e", "npm_config_cache=/cache/npm"];
        // The peak is read inside the container, from its own cgroup: page cache counts, and so do the containers nested in it.
        const script = `( ${check.script} ); status=$?; echo "__peak__ $(cat /sys/fs/cgroup/memory.peak 2>/dev/null)"; exit $status`;
        process.stderr.write(`${posture} ${name}...\n`);
        const result = await runContainer(`${PREFIX}-${posture}-${name}`, [...SHAPE, ...POSTURES[posture], "--memory", options.memory, ...(options.cpus ? ["--cpuset-cpus", options.cpus] : []), "--network", NETWORK, ...mounts, ...env, check.chrome ? options["chrome-image"] : options.image, "sh", "-c", script], check.timeout);
        const peak = Number(/__peak__ (\d+)/.exec(result.out)?.[1]);
        const passed = result.status === 0;
        rows.push({ posture, check: check.title, passed, seconds: Math.round(result.seconds), memory: peak ? `${Math.round(peak / 2 ** 20)} MiB` : "not read", note: passed ? (check.summary(result.out) ?? "") : firstError(result.out) });
        process.stderr.write(`${result.out}\n`);
      }
    }
    if (only.includes("push") || only.includes("relay")) process.stderr.write(`double saw: ${docker(["exec", DOUBLE, "node", "-e", "fetch('http://127.0.0.1:8080/log').then(r => r.text()).then(console.log)"])}\n`);
  } finally {
    cleanup();
  }
  console.log("| Posture | Check | Result | Time | Peak memory | Note |\n| --- | --- | --- | --- | --- | --- |");
  for (const r of rows) console.log(`| ${r.posture} | ${r.check} | ${r.passed ? "pass" : "fail"} | ${r.seconds} s | ${r.memory} | ${r.note.replaceAll("|", "\\|")} |`);
}

await main();
