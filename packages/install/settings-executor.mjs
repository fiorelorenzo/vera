// LOR-641: how the Settings service (packages/settings) applies a change on the compose profile, where the host's services are
// containers and not units. The service hands each step of an apply plan to an executor (`{ run(step) }`, `executors.mjs`), and this is
// the only one (LOR-1126). Five steps:
//
//   preflight    render a copy of the changed tenant to see that it renders (`assistant render all --preflight`)
//   apply        `assistant apply --class sync|render|doctor`, which runs `docker compose up`
//   restartUnit  `docker compose restart <service>`: a service reads the tenant once at start, and restarting the
//                container starts it again
//   units        a feature switch turned services on or off: `up -d` the ones it added (those the render put in
//                COMPOSE_PROFILES), `stop` and remove the ones it took away
//   rebuild      stamp the tenant's brand on the head's base image (`deploy/overlay/build.mjs`, with the base the install recorded
//                in `ASSISTANT_HEAD_IMAGE`, since a box with nothing but Docker has no fork checkout)
//
// Nothing here is a shell. Every command is `docker` and an argument list, a unit is a name
// from the service's allowlist and never a path or an option, and the one thing a request chooses is which fixed step runs.
import { withoutOwned } from "./render-compose.mjs";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultStateDir } from "@assistant/core/browser-gate-key.mjs";
import { CREDENTIAL_VALUE_PATTERN } from "@assistant/core/tenant.mjs";
import { serviceOfUnit } from "./service-spec.mjs";

// The code this container runs: the overlay build and the CLI live here, not in the product's host copy.
const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TAIL = 4096;
const TIMEOUT_MS = { preflight: 5 * 60_000, apply: 20 * 60_000, restartUnit: 120_000, units: 300_000, rebuild: 60 * 60_000 };
// What a child must not inherit: the service's own key to the identity signing and its listening settings.
const STRIP = ["ASSISTANT_IDENTITY_KEY", "SETTINGS_HOST", "SETTINGS_PORT", "SETTINGS_ALLOW_NON_LOOPBACK"];
const SERVICE_NAME = /^[a-z][a-z0-9-]*$/;

/** The last bytes of a command's output with any line that looks like a credential taken out. */
export function tail(text) {
  const cut = text.length > TAIL ? `...${text.slice(-TAIL)}` : text;
  return cut.split("\n").map((line) => (new RegExp(CREDENTIAL_VALUE_PATTERN.source).test(line) ? "[line with a credential removed]" : line)).join("\n");
}

function spawnRun(file, args, { env, timeoutMs, cwd }) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk) => {
      output += chunk.toString("utf8");
      if (output.length > 256 * 1024) output = output.slice(-128 * 1024);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (err) => { clearTimeout(timer); resolve({ ok: false, code: null, output: `could not run ${file}: ${err.message}` }); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ ok: code === 0, code, output: tail(signal ? `${output}\nstopped by ${signal} (timed out)` : output) }); });
  });
}

/** The profiles the last render put in `compose.env`: the services this tenant's features enable. */
export function renderedProfiles(stateDir) {
  const file = join(stateDir, "compose.env");
  if (!existsSync(file)) return [];
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith("COMPOSE_PROFILES="));
  return line ? line.slice("COMPOSE_PROFILES=".length).split(",").filter(Boolean) : [];
}

/**
 * @param {{ tenantId: string, repoRoot?: string, env?: NodeJS.ProcessEnv, run?: typeof spawnRun, units?: Set<string>, stateDir?: string }} options
 */
export function composeExecutor({ tenantId, repoRoot = CODE_ROOT, env = process.env, run = spawnRun, units, stateDir = defaultStateDir(tenantId) }) {
  const cli = join(repoRoot, "packages", "cli", "bin", "assistant.mjs");
  const baseEnv = () => {
    const out = { ...env };
    for (const name of STRIP) delete out[name];
    return out;
  };
  const product = env.ASSISTANT_REPO_ROOT ?? repoRoot;
  const project = ["compose", "-f", join(product, "deploy", "compose", "compose.yml"), "--project-directory", stateDir, "--env-file", join(stateDir, "compose.env")];
  const childEnv = () => {
    const out = withoutOwned(env);
    for (const name of STRIP) delete out[name];
    return out;
  };
  const docker = (args, timeoutMs) => run("docker", [...project, ...args], { env: childEnv(), timeoutMs, cwd: product });

  /** A unit name to the compose service it became, refused unless the service's allowlist names it. */
  const serviceOf = (unit) => {
    if (typeof unit !== "string" || (units && !units.has(unit))) return { error: `refused: ${String(unit).slice(0, 80)} is not a unit this service may restart` };
    const name = serviceOfUnit(unit);
    if (!SERVICE_NAME.test(name) || name === "settings") return { error: `refused: ${name} is not a service this service may restart` };
    return { name };
  };

  return {
    async run(step) {
      switch (step.kind) {
        case "preflight": {
          const childEnv = baseEnv();
          delete childEnv.ASSISTANT_TENANT_DIR; // a copy under `tenantsRoot` is what is rendered, found by id
          childEnv.ASSISTANT_TENANTS_ROOT = step.tenantsRoot;
          return run(process.execPath, [cli, "render", "all", "--tenant", tenantId, "--out", step.out, "--preflight"], { env: childEnv, timeoutMs: TIMEOUT_MS.preflight, cwd: repoRoot });
        }
        case "apply": {
          if (!["sync", "render", "doctor"].includes(step.class)) return { ok: false, code: null, output: `refused: unknown class ${String(step.class)}` };
          const args = [cli, "apply", "--tenant", tenantId, "--class", step.class, ...(step.roles ? ["--roles"] : []), ...(step.doctor === false ? ["--skip-doctor"] : []), ...(step.sync === false ? ["--skip-sync"] : [])];
          return run(process.execPath, args, { env: baseEnv(), timeoutMs: TIMEOUT_MS.apply, cwd: repoRoot });
        }
        case "restartUnit": {
          const svc = serviceOf(step.unit);
          if (svc.error) return { ok: false, code: null, output: svc.error };
          return docker(["restart", svc.name], TIMEOUT_MS.restartUnit);
        }
        case "units": {
          const lines = [];
          const toService = (list) => (list ?? []).map(serviceOf);
          const bad = [...toService(step.enable), ...toService(step.disable)].filter((s) => s.error);
          if (bad.length) return { ok: false, code: null, output: bad.map((b) => b.error).join("; ") };
          const wanted = new Set(renderedProfiles(stateDir));
          const enable = toService(step.enable).map((s) => s.name).filter((n) => wanted.has(n));
          const skipped = toService(step.enable).map((s) => s.name).filter((n) => !wanted.has(n));
          const disable = toService(step.disable).map((s) => s.name);
          for (const name of skipped) lines.push(`${name} is not rendered for this tenant, so it is not started`);
          if (enable.length) {
            const r = await docker(["up", "-d", ...enable], TIMEOUT_MS.units);
            lines.push(`up -d ${enable.join(" ")}: ${r.ok ? "ok" : `failed (${r.code})`}`);
            if (!r.ok) return { ok: false, code: r.code, output: [...lines, r.output].join("\n") };
          }
          if (disable.length) {
            const stopped = await docker(["stop", ...disable], TIMEOUT_MS.units);
            lines.push(`stop ${disable.join(" ")}: ${stopped.ok ? "ok" : `failed (${stopped.code})`}`);
            if (!stopped.ok) return { ok: false, code: stopped.code, output: [...lines, stopped.output].join("\n") };
            const removed = await docker(["rm", "-f", ...disable], TIMEOUT_MS.units);
            lines.push(`rm ${disable.join(" ")}: ${removed.ok ? "ok" : `failed (${removed.code})`}`);
            if (!removed.ok) return { ok: false, code: removed.code, output: [...lines, removed.output].join("\n") };
          }
          return { ok: true, code: 0, output: lines.join("\n") || "services are up to date" };
        }
        case "rebuild": {
          const base_ = env.ASSISTANT_HEAD_IMAGE;
          if (!base_) return { ok: false, code: null, output: "refused: ASSISTANT_HEAD_IMAGE (the head's base image, install.env) is not set, so there is nothing to stamp the brand on" };
          return run(process.execPath, [join(repoRoot ?? CODE_ROOT, "deploy", "overlay", "build.mjs"), "--tenant", tenantId, "--base", base_, "--state-dir", stateDir], {
            env: { ...childEnv(), ASSISTANT_OVERLAY_WORKDIR: join(stateDir, "overlay") },
            timeoutMs: TIMEOUT_MS.rebuild,
            cwd: product,
          });
        }
        default:
          return { ok: false, code: null, output: `refused: unknown step ${String(step.kind)}` };
      }
    },
  };
}
