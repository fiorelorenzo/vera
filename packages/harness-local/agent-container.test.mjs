import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_SECCOMP_FILE, agentContainerFromEnv, agentSecurityOptSent, containerLaunch, runSlug, stagedMounts } from "./agent-container.mjs";
import { realWorktree } from "./git-fixture.mjs";
import { CREDENTIAL_PLACES } from "./run-guards.mjs";

const container = { image: "assistant-worker:dev", network: "assistant-agents", tenantId: "assistant", passEnv: ["ANTHROPIC_API_KEY"] };

function worktree() {
  return realWorktree();
}

test("the environment turns the isolation on only when the compose service names an image and a network", () => {
  assert.equal(agentContainerFromEnv({}, "t"), null);
  assert.equal(agentContainerFromEnv({ ASSISTANT_AGENT_IMAGE: "i" }, "t"), null);
  assert.deepEqual(agentContainerFromEnv({ ASSISTANT_AGENT_IMAGE: "i", ASSISTANT_AGENT_NETWORK: "n" }, "t"), { image: "i", network: "n", tenantId: "t" });
  // LOR-1170: a route-out network named is what puts a run behind its egress sidecar: `network` is then the internal one.
  assert.deepEqual(agentContainerFromEnv({ ASSISTANT_AGENT_IMAGE: "i", ASSISTANT_AGENT_NETWORK: "n", ASSISTANT_AGENT_EGRESS_NETWORK: "out", ASSISTANT_AGENT_SOCKETS: "/s" }, "t"), { image: "i", network: "n", tenantId: "t", sockets: "/s", egress: { network: "out" } });
});

test("an agent with an egress proxy is given its address by name, the resolver that routes nowhere, and is on the one network it was named (LOR-1170)", () => {
  const w = worktree();
  try {
    const proxy = `http://run:${"d".repeat(48)}@assistant-agent-assistant--lor-9-abc123--egress:3128`;
    const out = containerLaunch({ command: "omp", args: [], env: {} }, { container: { ...container, network: "assistant-agent-runs", egress: { network: "assistant-agents", proxy } }, cwd: w.wt, identifier: "LOR-9", rand: () => "abc123" });
    const a = out.args;
    const at = (flag) => a[a.indexOf(flag) + 1];
    assert.equal(at("--network"), "assistant-agent-runs", "the internal network, never the route-out one");
    assert.equal(at("--dns"), "192.0.2.1");
    assert.ok(a.includes("ASSISTANT_EGRESS_PROXY"));
    assert.ok(!a.join(" ").includes("dddd"), "the token is in the docker CLI's environment, not an argument");
    assert.equal(out.env.ASSISTANT_EGRESS_PROXY, proxy);
    // Without a proxy nothing of it is there.
    const plain = containerLaunch({ command: "omp", args: [], env: {} }, { container, cwd: w.wt, identifier: "LOR-9", rand: () => "abc123" });
    assert.ok(!plain.args.includes("--dns") && !plain.args.includes("ASSISTANT_EGRESS_PROXY"));
    assert.equal(plain.env.ASSISTANT_EGRESS_PROXY, undefined);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the agent's container has its own network, no capability, a read-only root, the worktree and its repository, and only the environment named", () => {
  const w = worktree();
  try {
    const out = containerLaunch(
      { command: "/usr/local/bin/node", args: ["/opt/assistant/agent.mjs", "--rpc"], env: { OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: "/x", PATH: "/evil" } },
      { container, cwd: w.wt, identifier: "LOR-9", skills: {}, rand: () => "abc123" },
    );
    assert.equal(out.command, "docker");
    const a = out.args;
    const at = (flag) => a[a.indexOf(flag) + 1];
    assert.equal(a[0], "run");
    assert.ok(a.includes("-i") && a.includes("--rm") && a.includes("--init"));
    assert.equal(at("--name"), "assistant-agent-assistant--lor-9-abc123");
    assert.equal(at("--network"), "assistant-agents");
    assert.equal(at("--user"), "1000:1000");
    assert.equal(at("--cap-drop"), "ALL");
    // LOR-822: the user namespaces and the mounts a sandbox inside the container makes (seccomp profile by its file, AppArmor off), on top of no new privileges, and nothing else of the confinement relaxed.
    assert.deepEqual(a.flatMap((x, i) => (x === "--security-opt" ? [a[i + 1]] : [])), ["no-new-privileges:true", `seccomp=${AGENT_SECCOMP_FILE}`, "apparmor=unconfined"]);
    assert.ok(!a.includes("--cap-add") && !a.includes("--privileged") && !a.some((x) => String(x).startsWith("--userns")));
    assert.ok(a.includes("--read-only"));
    assert.equal(at("--workdir"), w.wt);
    const mounts = a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : []));
    const entry = w.pin.gitDir;
    assert.deepEqual(mounts, [`${w.wt}:${w.wt}`, `${w.pin.commonDir}:${w.pin.commonDir}`, `${entry}:${entry}`, `${w.pin.commonDir}/config:${w.pin.commonDir}/config:ro`, `${w.pin.commonDir}/hooks:${w.pin.commonDir}/hooks:ro`, `${w.pin.commonDir}/info:${w.pin.commonDir}/info:ro`, `${entry}/gitdir:${entry}/gitdir:ro`, `${entry}/commondir:${entry}/commondir:ro`, `${w.wt}/.git:${w.wt}/.git:ro`]);
    assert.ok(!a.includes("--privileged") && !a.includes("--pid") && !a.includes("host"));
    // Environment by name: the value is never an argument, PATH of the supervisor is not handed on, and the image and command come last, after `--`.
    const envs = a.flatMap((x, i) => (x === "-e" ? [a[i + 1]] : []));
    assert.deepEqual(envs, ["HOME=/tmp", "OMP_AUTH_BROKER_ACCOUNT_POOL_FILE", "ANTHROPIC_API_KEY"]);
    assert.ok(!a.join(" ").includes("/evil"));
    assert.deepEqual(a.slice(a.indexOf("--") + 1), ["assistant-worker:dev", "/usr/local/bin/node", "/opt/assistant/agent.mjs", "--rpc"]);
    assert.deepEqual(out.env, { OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: "/x" }, "the CLI's own environment carries the values; passEnv names without a value pass through from the supervisor's environment");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a staged skills overlay is mounted read-only as the file itself, and nothing else of the dispatch container's tmp is", () => {
  const w = worktree();
  try {
    const stage = join(w.dir, "stage");
    mkdirSync(join(stage, "person-skills"), { recursive: true });
    writeFileSync(join(stage, "omp.yml"), "x");
    assert.deepEqual(stagedMounts({ ompConfig: join(stage, "omp.yml"), personDir: join(stage, "person-skills") }).sort(), [join(stage, "omp.yml"), join(stage, "person-skills")].sort(), "never the stage directory every run stages into");
    assert.deepEqual(stagedMounts({}), []);
    const a = containerLaunch({ command: "c", args: [], env: {} }, { container, cwd: w.wt, identifier: "x", skills: { personDir: join(stage, "person-skills") } }).args;
    assert.ok(a.includes(`${join(stage, "person-skills")}:${join(stage, "person-skills")}:ro`));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a run's staged omp directory is mounted read-only into its own container; the directory another run staged is refused", () => {
  const w = worktree();
  try {
    const stage = join(w.dir, "stage");
    const own = join(stage, "dispatch-lor-9.omp-agent");
    const other = join(stage, "dispatch-lor-10.omp-agent");
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    const launch = { command: "omp", args: ["--mode", "rpc"], env: {} };
    const a = containerLaunch(launch, { container, cwd: w.wt, identifier: "LOR-9", ompDir: own }).args;
    const mounts = a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : []));
    assert.ok(mounts.includes(`${own}:${own}:ro`));
    assert.ok(!mounts.some((m) => m.includes(other)) && !mounts.some((m) => m.startsWith(`${stage}:`)), "nothing else of the stage directory");
    assert.throws(() => containerLaunch(launch, { container, cwd: w.wt, identifier: "LOR-9", ompDir: other }), /not the omp directory staged for this run/);
    assert.throws(() => containerLaunch(launch, { container, cwd: w.wt, identifier: "LOR-9", ompDir: stage }), /not the omp directory staged/);
    assert.equal(runSlug("LOR-9"), "lor-9");
    assert.equal(containerLaunch(launch, { container, cwd: w.wt, identifier: "LOR-9" }).args.some((x) => String(x).includes("omp-agent")), false, "a run with no memory mounts none");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("only omp's /tmp may hold code to run: it unpacks its native addon there and a noexec mount cannot map it", () => {
  const w = worktree();
  try {
    const tmpfsOf = (command) => { const a = containerLaunch({ command, args: [], env: {} }, { container, cwd: w.wt, identifier: "x" }).args; return a[a.indexOf("--tmpfs") + 1]; };
    assert.equal(tmpfsOf("omp"), "/tmp:rw,exec,nosuid,nodev,size=2g");
    assert.equal(tmpfsOf("/usr/local/bin/node"), "/tmp:rw,nosuid,nodev,size=2g");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("the socket directory comes from the compose service's environment, and the container is given that one directory read-only and starts the forwarders before the agent (LOR-816)", () => {
  const env = { ASSISTANT_AGENT_IMAGE: "i", ASSISTANT_AGENT_NETWORK: "n", ASSISTANT_AGENT_SOCKETS: "/srv/assistant/run/sockets/agents" };
  assert.deepEqual(agentContainerFromEnv(env, "t"), { image: "i", network: "n", tenantId: "t", sockets: "/srv/assistant/run/sockets/agents" });
  const w = worktree();
  try {
    const sockets = "/srv/assistant/run/sockets/agents";
    const a = containerLaunch({ command: "omp", args: ["--x"], env: {} }, { container: { ...container, sockets }, cwd: w.wt, identifier: "LOR-9", rand: () => "abc123" }).args;
    const mounts = a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : []));
    assert.ok(mounts.includes(`${sockets}:/run/assistant/agent-sockets:ro`), "the one directory of sockets, read-only, at the fixed path the forwarder looks in");
    assert.equal(mounts.filter((m) => m.includes("/run/")).length, 1, "nothing else of the host's run directory");
    assert.deepEqual(a.slice(a.indexOf("--") + 1), ["assistant-worker:dev", "node", "/opt/assistant/packages/harness-local/agent-entry.mjs", "omp", "--x"]);
    assert.ok(!a.join(" ").includes("172.30"), "no address of the host or of a bridge");
    // An install without sockets (nothing of this change reaches it) runs the agent as before.
    assert.deepEqual(containerLaunch({ command: "c", args: [], env: {} }, { container, cwd: w.wt, identifier: "LOR-9" }).args.slice(-3), ["--", "assistant-worker:dev", "c"]);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("a research run is given its scratch directory and no git mount: it has no repository, so no record of a git directory (LOR-817)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "research-"));
  try {
    const launch = { command: "omp", args: [], env: {} };
    assert.throws(() => containerLaunch(launch, { container, cwd: scratch, identifier: "RES-1" }), /has no record of its git directory/, "a worktree run needs its record, and a scratch directory has none");
    const a = containerLaunch(launch, { container: { ...container, sockets: "/s/agents" }, cwd: scratch, identifier: "RES-1", research: true, rand: () => "abc123" }).args;
    const mounts = a.flatMap((x, i) => (x === "-v" ? [a[i + 1]] : []));
    assert.deepEqual(mounts, [`${scratch}:${scratch}`, "/s/agents:/run/assistant/agent-sockets:ro"]);
    assert.equal(a[a.indexOf("--workdir") + 1], scratch);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("the seccomp profile is Docker's default plus the namespace calls bubblewrap needs and nothing that widens the kernel further, and the guard is told the same options as the CLI sends", () => {
  const profile = JSON.parse(readFileSync(AGENT_SECCOMP_FILE, "utf8"));
  assert.ok(existsSync(AGENT_SECCOMP_FILE));
  assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO", "everything not named is refused");
  const unconditional = new Set(profile.syscalls.filter((s) => s.action === "SCMP_ACT_ALLOW" && !s.includes?.caps && !s.excludes?.caps && !s.args).flatMap((s) => s.names));
  for (const name of ["clone", "unshare", "mount", "umount2", "pivot_root"]) assert.ok(unconditional.has(name), `${name} is what the sandbox is built with`);
  // What a user namespace alone does not make safe stays behind its capability, as in Docker's default.
  for (const name of ["bpf", "perf_event_open", "setns", "kexec_load", "init_module", "open_tree", "move_mount", "fsopen", "keyctl", "chroot"]) assert.ok(!unconditional.has(name), `${name} stays refused`);
  const sent = agentSecurityOptSent();
  assert.deepEqual(sent.map((o) => o.split("=")[0]), ["no-new-privileges:true", "seccomp", "apparmor"]);
  assert.deepEqual(JSON.parse(sent[1].slice("seccomp=".length)), profile);
  assert.equal(sent[2], "apparmor=unconfined");
});

test("no path where a credential or the installation's state lives is in a run's container, and no directory above one: a script the agent writes finds nothing of them to read (LOR-1162)", () => {
  const home = mkdtempSync(join(tmpdir(), "agent-home-"));
  try {
    const places = CREDENTIAL_PLACES.map((place) => join(home, place));
    for (const place of places) mkdirSync(place.endsWith(".json") || place.endsWith(".netrc") || place.endsWith(".npmrc") ? join(place, "..") : place, { recursive: true });
    // the worst layout: the run's worktree, the staged files and the sockets are all siblings of those places in the same home
    const w = worktree();
    const staged = join(home, ".cache", "tmp");
    mkdirSync(staged, { recursive: true });
    const gate = join(staged, "dispatch-lor-9.omp-gate.mjs");
    const overlay = join(staged, "dispatch-lor-9.omp-settings.yml");
    writeFileSync(gate, "export default () => {}\n");
    writeFileSync(overlay, "mcp: {}\n");
    const out = containerLaunch({ command: "omp", args: ["--mode", "rpc-ui"], env: {} }, { container: { ...container, sockets: join(home, ".local", "run", "sockets", "agents") }, cwd: w.wt, identifier: "LOR-9", skills: { ompConfig: overlay }, ompGate: gate, rand: () => "abc123" });
    const mounts = out.args.flatMap((x, i) => (out.args[i - 1] === "-v" ? [x.split(":")[0]] : []));
    assert.ok(mounts.length >= 3, `the worktree, its repository and what was staged are mounted: ${mounts.join(", ")}`);
    for (const mount of mounts) {
      for (const place of places) {
        assert.equal(mount === place || mount.startsWith(`${place}/`), false, `${mount} is inside ${place}`);
        assert.equal(place.startsWith(`${mount}/`), false, `${mount} holds ${place}`);
      }
      assert.notEqual(mount, home, "the home is not mounted");
    }
    // and nothing of the home reaches the container's own: its home is a tmpfs
    assert.equal(out.args[out.args.indexOf("-e") + 1], "HOME=/tmp");
    assert.ok(out.args.includes("--read-only"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
