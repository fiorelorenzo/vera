// LOR-779 on LOR-793: "Update now" in Settings starts one throwaway container of the services image through the settings guard, the updater, which runs `assistant update`
// or `assistant rollback` and is given the install's root and the daemon's own socket. That is the one container this guard hands the socket to, so the create is pinned to the
// letter and these tests try to break the pin. The calls in the fixture are the ones the real docker CLI (the one installed on the box) sent to a recording stand-in for
// the daemon socket for `docker run -d ...` with the flags of `packages/install/update/helper.mjs` (an update, an update with `--to`, a rollback), then `docker inspect`,
// `docker rm -f` and an inspect by id. The bodies are the CLI's; the names and paths are replaced. The CLI builds `Env` and `Binds` from maps, so their order differs between runs: the
// fixture holds the order of one of them and the guard reads the set.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContainerBrowserSchema } from "@assistant/harness-container/config.mjs";
import { decide, settingsOptionsFromEnv, settingsPolicyFromTenant } from "./docker-guard.mjs";
import { UPDATER_NAME, updaterArgs, updaterCommand, updaterCreateProblem, updaterEnv, updaterName } from "./update/helper.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(join(HERE, "docker-guard.update.fixture.json"), "utf8"));
const IMAGE = "assistant-services:latest";
const ROOT = "/srv/assistant";
const ENV = {
  DOCKER_GUARD_PROJECT: "librechat",
  DOCKER_GUARD_IMAGES: `${IMAGE},assistant-worker:latest,mongo:8.0.20`,
  DOCKER_GUARD_BIND_ROOTS: `${ROOT}/admin:${ROOT}/home`,
  DOCKER_GUARD_UPDATE_IMAGE: IMAGE,
  DOCKER_GUARD_UPDATE_ROOT: ROOT,
};
const tenant = { id: "assistant", containerBrowser: ContainerBrowserSchema.parse({ secretFile: "m", voices: { chat: { port: 9391, egress: ["example.com"] } } }) };
const clone = (x) => JSON.parse(JSON.stringify(x));
const fresh = (env = ENV) => settingsPolicyFromTenant(tenant, settingsOptionsFromEnv(env));
const judge = (item, policy = fresh()) => {
  const url = new URL(item.url, "http://docker");
  return decide(policy, { method: item.method, path: url.pathname, query: url.searchParams, body: item.body });
};
const refusal = (verdict) => {
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
  return verdict.reason;
};
const creates = FIXTURE.filter((f) => f.url.includes("/containers/create"));
const recorded = (label) => clone(creates.find((f) => f.label === label));
/** The recorded create of `label`, mutated, judged by a guard that has seen nothing else. */
const created = (label, mutate, env = ENV) => {
  const item = recorded(label);
  mutate?.(item.body, item);
  return judge(item, fresh(env));
};
const setEnv = (body, key, value) => {
  body.Env = body.Env.filter((e) => !e.startsWith(`${key}=`));
  if (value !== undefined) body.Env.push(`${key}=${value}`);
};

test("the three creates the docker CLI sent are allowed as sent, and so is each later call on the container, by name and by the id the daemon answered with", () => {
  const policy = fresh();
  let pending = null;
  for (const item of FIXTURE) {
    const path = new URL(item.url, "http://docker").pathname;
    const id = path.match(/^\/v[\d.]+\/containers\/([0-9a-f]{64})\//)?.[1] ?? (/\/containers\/[0-9a-f]{64}\/json$/.test(path) ? path.split("/")[3] : null);
    if (id && pending) policy.ids.set(id, pending);
    pending = path.endsWith("/containers/create") ? new URL(item.url, "http://docker").searchParams.get("name") : pending;
    const verdict = judge(item, policy);
    assert.equal(verdict.allow, true, `${item.label}: ${item.method} ${item.url}: ${JSON.stringify(verdict)}`);
    if (!path.endsWith("/containers/create")) assert.deepEqual(verdict.owns.label, ["com.assistant.update", "true"], "a verb on an updater is read for its label first");
  }
  assert.deepEqual(FIXTURE.filter((f) => f.url.includes("/containers/create")).map((f) => f.label), ["update", "update to", "rollback"]);
  assert.ok(FIXTURE.some((f) => f.method === "POST" && f.url.endsWith("/start")) && FIXTURE.some((f) => f.method === "DELETE"));
});

/** What the docker CLI makes of the flags of `updaterArgs`: the create body of the flags that helper uses, in the fields the CLI fills. */
function bodyOf(args) {
  const flag = (f) => args.flatMap((a, n) => (a === f ? [args[n + 1]] : []));
  const i = args.lastIndexOf("-e") + 2;
  const template = recorded("update");
  return {
    ...template.body,
    User: flag("--user")[0],
    Env: flag("-e"),
    Cmd: args.slice(i + 1),
    Image: args[i],
    Labels: Object.fromEntries(flag("--label").map((l) => l.split("="))),
    HostConfig: { ...template.body.HostConfig, Binds: flag("-v"), NetworkMode: flag("--network")[0], GroupAdd: flag("--group-add"), AutoRemove: args.includes("--rm") },
  };
}

test("the arguments the Settings service runs are the ones the guard accepts, and they are the ones the CLI was recorded with", () => {
  const name = updaterName("0123456789abcdef");
  assert.match(name, UPDATER_NAME);
  const base = { name, image: IMAGE, root: ROOT, tenant: "assistant", gid: "988" };
  const update = updaterArgs({ ...base, kind: "update" });
  assert.deepEqual(update, [
    "run", "-d", "--rm", "--name", name, "--label", "com.assistant.update=true", "--network", "host", "--user", "1000:1000", "--group-add", "988",
    "-v", "/srv/assistant:/srv/assistant", "-v", "/var/run/docker.sock:/var/run/docker.sock",
    "-e", "HOME=/srv/assistant/admin", "-e", "ASSISTANT_SVC_HOME=/srv/assistant/home", "-e", "ASSISTANT_ROOT=/srv/assistant", "-e", "ASSISTANT_REPO_ROOT=/srv/assistant/product", "-e", "DOCKER_GID=988",
    IMAGE, "node", "packages/cli/bin/assistant.mjs", "update", "--from-settings", "--root", "/srv/assistant", "--tenant", "assistant",
  ]);
  assert.deepEqual(updaterArgs({ ...base, kind: "rollback" }).slice(-8), ["node", "packages/cli/bin/assistant.mjs", "rollback", "--from-settings", "--root", "/srv/assistant", "--tenant", "assistant"].slice(0, 8));
  assert.deepEqual(updaterArgs({ ...base, kind: "update", to: "1.2.3" }).slice(-2), ["--to", "1.2.3"]);
  const policy = fresh();
  for (const [args, label] of [[update, "update"], [updaterArgs({ ...base, kind: "update", to: "1.2.3" }), "update to"], [updaterArgs({ ...base, kind: "rollback" }), "rollback"]]) {
    const url = `/v1.54/containers/create?name=${name}`;
    assert.deepEqual(judge({ method: "POST", url, body: bodyOf(args) }, policy), { allow: true }, label);
    // The body built from the helper's arguments is the one the CLI was recorded sending: the fields that carry a value, and the command.
    const sent = recorded(label).body;
    const built = bodyOf(args);
    assert.deepEqual({ ...built, Env: [...built.Env].sort(), HostConfig: { Binds: [...built.HostConfig.Binds].sort(), NetworkMode: built.HostConfig.NetworkMode, GroupAdd: built.HostConfig.GroupAdd, AutoRemove: built.HostConfig.AutoRemove } },
      { ...sent, Env: [...sent.Env].sort(), HostConfig: { Binds: [...sent.HostConfig.Binds].sort(), NetworkMode: sent.HostConfig.NetworkMode, GroupAdd: sent.HostConfig.GroupAdd, AutoRemove: sent.HostConfig.AutoRemove } }, label);
  }
  // The builders refuse what the guard would: a caller cannot assemble a shape the guard refuses and learn it at the daemon.
  assert.throws(() => updaterArgs({ ...base, kind: "rollback", to: "1.2.3" }), /rollback takes no target/);
  assert.throws(() => updaterArgs({ ...base, kind: "update", to: "1.2.3; rm" }), /not a release version/);
  assert.throws(() => updaterArgs({ ...base, kind: "update", root: "relative/root" }), /absolute path/);
  assert.throws(() => updaterArgs({ ...base, kind: "update", name: "assistant-update-xyz" }), /not an updater container name/);
  assert.throws(() => updaterArgs({ ...base, kind: "update", gid: "docker" }), /numeric group/);
  assert.deepEqual(updaterEnv({ root: ROOT, gid: 5 }), ["HOME=/srv/assistant/admin", "ASSISTANT_SVC_HOME=/srv/assistant/home", "ASSISTANT_ROOT=/srv/assistant", "ASSISTANT_REPO_ROOT=/srv/assistant/product", "DOCKER_GID=5"]);
  assert.equal(updaterCommand({ kind: "update", root: ROOT, tenant: "assistant", to: "2.0.0-rc.1" }).at(-1), "2.0.0-rc.1");
});

test("the order the CLI sends the environment and the binds in does not matter, their content does", () => {
  assert.deepEqual(created("update", (b) => { b.Env.reverse(); b.HostConfig.Binds.reverse(); }), { allow: true });
  assert.match(refusal(created("update", (b) => b.Env.pop())), /exactly the five variables/);
});

test("a create is refused, with a reason that says what an updater is, for every way it differs from the one shape", () => {
  const cases = {
    "a different image": [(b) => { b.Image = "assistant-worker:latest"; }, /is not the install's services image/],
    "a different root, consistently": [(b) => { for (const k of ["Env", "Cmd"]) b[k] = b[k].map((v) => v.replaceAll(ROOT, "/srv/other")); b.HostConfig.Binds = ["/srv/other:/srv/other", "/var/run/docker.sock:/var/run/docker.sock"]; }, /binds are exactly/],
    "a different root in the command only": [(b) => { b.Cmd[5] = "/srv/other"; }, /runs exactly/],
    "a different tenant": [(b) => { b.Cmd[7] = "someone-else"; }, /runs exactly/],
    "an extra bind": [(b) => { b.HostConfig.Binds.push("/etc:/etc"); }, /binds are exactly/],
    "the root bound read-write elsewhere": [(b) => { b.HostConfig.Binds[0] = `/:${ROOT}`; }, /binds are exactly/],
    "a missing socket bind": [(b) => { b.HostConfig.Binds.pop(); }, /binds are exactly/],
    "a host path in place of the socket": [(b) => { b.HostConfig.Binds[1] = "/etc/shadow:/var/run/docker.sock"; }, /binds are exactly/],
    "a mount (not a bind)": [(b) => { b.HostConfig.Mounts = [{ Type: "bind", Source: "/etc", Target: "/e" }]; }, /host setting Mounts is refused/],
    "a tmpfs": [(b) => { b.HostConfig.Tmpfs = { "/t": "" }; }, /host setting Tmpfs is refused/],
    Privileged: [(b) => { b.HostConfig.Privileged = true; }, /privileged/],
    "an added capability": [(b) => { b.HostConfig.CapAdd = ["SYS_ADMIN"]; }, /host setting CapAdd is refused/],
    "a device": [(b) => { b.HostConfig.Devices = [{ PathOnHost: "/dev/kmsg", PathInContainer: "/dev/kmsg", CgroupPermissions: "rwm" }]; }, /host setting Devices is refused/],
    "the host's pid namespace": [(b) => { b.HostConfig.PidMode = "host"; }, /host setting PidMode is refused/],
    "the host's ipc namespace": [(b) => { b.HostConfig.IpcMode = "host"; }, /host setting IpcMode is refused/],
    "the host's user namespace": [(b) => { b.HostConfig.UsernsMode = "host"; }, /host setting UsernsMode is refused/],
    "the host's uts namespace": [(b) => { b.HostConfig.UTSMode = "host"; }, /host setting UTSMode is refused/],
    "a security option": [(b) => { b.HostConfig.SecurityOpt = ["seccomp=unconfined"]; }, /host setting SecurityOpt is refused/],
    "a restart policy": [(b) => { b.HostConfig.RestartPolicy = { Name: "always", MaximumRetryCount: 0 }; }, /restart policy/],
    "an extra environment variable": [(b) => { b.Env.push("EXTRA=1"); }, /exactly the five variables/],
    "a changed environment value": [(b) => setEnv(b, "ASSISTANT_REPO_ROOT", "/srv/assistant/other"), /exactly the five variables/],
    "a repo root outside the root": [(b) => setEnv(b, "ASSISTANT_REPO_ROOT", "/opt/product"), /exactly the five variables/],
    "a missing environment variable": [(b) => setEnv(b, "HOME", undefined), /exactly the five variables/],
    "a group id that is not the one in DOCKER_GID": [(b) => { b.HostConfig.GroupAdd = ["0"]; }, /exactly the five variables/],
    "two groups": [(b) => { b.HostConfig.GroupAdd = ["988", "0"]; }, /exactly one numeric group/],
    "a group by name": [(b) => { b.HostConfig.GroupAdd = ["root"]; setEnv(b, "DOCKER_GID", "root"); }, /exactly one numeric group/],
    "an extra word in the command": [(b) => { b.Cmd.push("--force"); }, /runs exactly/],
    "a word before the command": [(b) => { b.Cmd.unshift("sh", "-c"); }, /not a command an updater runs/],
    "the other entry point": [(b) => { b.Cmd[1] = "packages/cli/bin/other.mjs"; }, /runs exactly/],
    "another subcommand": [(b) => { b.Cmd[2] = "doctor"; }, /not a command an updater runs/],
    "a missing --from-settings": [(b) => { b.Cmd.splice(3, 1); }, /runs exactly/],
    "an entrypoint": [(b) => { b.Entrypoint = ["sh"]; }, /field Entrypoint must be empty/],
    "stdin attached": [(b) => { b.AttachStdin = true; b.OpenStdin = true; b.StdinOnce = true; }, /must be empty/],
    "a tty": [(b) => { b.Tty = true; }, /field Tty must be empty/],
    "a working directory": [(b) => { b.WorkingDir = "/"; }, /field WorkingDir must be empty/],
    "exposed ports": [(b) => { b.ExposedPorts = { "80/tcp": {} }; }, /must be empty/],
    "a network attachment": [(b) => { b.NetworkingConfig = { EndpointsConfig: { bridge: { Aliases: ["x"] } } }; }, /field NetworkingConfig must be empty/],
    "a user other than 1000:1000": [(b) => { b.User = "0"; }, /the user is 1000:1000/],
    "root as a user": [(b) => { b.User = "0:0"; }, /the user is 1000:1000/],
    "no user": [(b) => { b.User = ""; }, /the user is 1000:1000/],
    "a second label": [(b) => { b.Labels["com.example.extra"] = "1"; }, /label com.assistant.update=true and no other/],
    "another label": [(b) => { b.Labels = { "com.assistant.backup": "true" }; }, /label com.assistant.update=true and no other/],
    "no label": [(b) => { b.Labels = {}; }, /label com.assistant.update=true and no other/],
    "the bridge network": [(b) => { b.HostConfig.NetworkMode = "bridge"; }, /host's network/],
    "no network": [(b) => { b.HostConfig.NetworkMode = "none"; }, /host's network/],
    "a container that stays": [(b) => { b.HostConfig.AutoRemove = false; }, /removes itself/],
    "a field spelt differently, with a value": [(b) => { b.HostConfig.privileged = true; }, /which the daemon reads as one/],
    "a field spelt twice in different cases": [(b) => { b.HostConfig.Privileged = false; b.HostConfig.PRIVILEGED = true; }, /which the daemon reads as one/],
    "an unknown field": [(b) => { b.Surprise = 1; }, /not spelt as one the updater sets/],
  };
  for (const [what, [mutate, reason]] of Object.entries(cases)) {
    const verdict = created("update", mutate);
    assert.equal(verdict.allow, false, `${what} was accepted`);
    const text = verdict.reason;
    assert.match(text, reason, what);
    assert.match(text, /an updater container is/, `${what}: the reason says what an updater container is`);
  }
  for (const to of ["1.2.3; rm", "1.2", "v1.2.3", "1.2.3 ", "1.2.3-", "latest", "", "../1.2.3", "1.2.3\n--root=/"]) {
    assert.match(refusal(created("update to", (b) => { b.Cmd[9] = to; })), /not a release version|runs exactly/, JSON.stringify(to));
  }
  assert.match(refusal(created("update", (b) => { b.Cmd.push("--to", "1.2.3; rm"); })), /not a release version/);
  assert.match(refusal(created("rollback", (b) => { b.Cmd.push("--to", "1.2.3"); })), /rollback takes no target version/);
  assert.match(refusal(created("update to", (b) => { b.Cmd.splice(8, 1); })), /runs exactly/);
  assert.match(refusal(created("update to", (b) => { b.Cmd[8] = "--from"; })), /runs exactly/);
  // A real version is one, with its prerelease parts.
  assert.deepEqual(created("update to", (b) => { b.Cmd[9] = "10.20.30-rc.1"; }), { allow: true });
  assert.deepEqual(created("rollback", (b) => { b.Cmd[2] = "update"; }), { allow: true });
});

test("the name is assistant-update-<16 hex>, and a create that carries none is not an updater's to accept", () => {
  for (const name of ["assistant-update-xyz", "assistant-update-0123456789ABCDEF", "assistant-update-0123456789abcdef0", "assistant-update-", "assistant-update-0123456789abcde"]) {
    assert.match(refusal(created("update", (b, item) => { item.url = `/v1.54/containers/create?name=${name}`; })), /is not an updater's \(assistant-update-<16 hex>\)/, name);
  }
  // Without `name`, the create does not name an updater: the project's rules judge it, and a body of this shape is not the project's.
  const item = recorded("update");
  item.url = "/v1.54/containers/create";
  assert.equal(judge(item).allow, false);
  // The name of a backup's container or a compose service is not an updater's, and an updater body under it is refused by the rules that own that name.
  for (const name of ["assistant-backup-0123456789abcdef", "assistant-pages", "assistant-librechat"]) {
    const other = recorded("update");
    other.url = `/v1.54/containers/create?name=${name}`;
    assert.equal(judge(other).allow, false, name);
    assert.doesNotMatch(judge(other).reason, /an updater container is/, name);
  }
});

test("a guard given no update image refuses to create an updater, and says so", () => {
  const { DOCKER_GUARD_UPDATE_IMAGE, DOCKER_GUARD_UPDATE_ROOT, ...without } = ENV;
  for (const env of [without, { ...without, DOCKER_GUARD_UPDATE_ROOT }]) {
    const policy = fresh(env);
    assert.equal(policy.update, null);
    assert.match(refusal(judge(recorded("update"), policy)), /no update image: no updater container is started through it/);
    assert.match(refusal(judge({ method: "POST", url: "/v1.54/containers/assistant-update-0123456789abcdef/start" }, policy)), /no update image/);
  }
  // An image with no root configured is a guard that cannot judge a root: it refuses, naming the configuration.
  assert.match(refusal(created("update", undefined, { ...ENV, DOCKER_GUARD_UPDATE_ROOT: "" })), /update configuration is unusable/);
  for (const root of ["relative", "/", "/srv/assistant/", "/srv/../etc", "/srv/a:b"]) {
    assert.match(refusal(created("update", undefined, { ...ENV, DOCKER_GUARD_UPDATE_ROOT: root })), /update configuration is unusable/, root);
  }
  assert.match(updaterCreateProblem({ body: recorded("update").body, image: IMAGE, root: ROOT, tenant: "" }), /update configuration is unusable/);
});

test("an updater is started, waited on, inspected, read for its logs and removed; never exec'd into, stopped, killed or changed", () => {
  const name = "assistant-update-0123456789abcdef";
  const owns = { kind: "container", name, label: ["com.assistant.update", "true"], mutating: true };
  for (const [method, path] of [["POST", `/v1.54/containers/${name}/start`], ["POST", `/v1.54/containers/${name}/wait?condition=removed`], ["GET", `/v1.54/containers/${name}/json`], ["GET", `/v1.54/containers/${name}/logs?stdout=1&stderr=1`], ["DELETE", `/v1.54/containers/${name}?force=1`]]) {
    assert.deepEqual(judge({ method, url: path }), { allow: true, owns }, `${method} ${path}`);
  }
  assert.match(refusal(judge({ method: "POST", url: `/v1.54/containers/${name}/exec`, body: { Cmd: ["sh"], AttachStdout: true } })), /never exec'd into/);
  for (const verb of ["stop?t=10", "kill?signal=9", "kill"]) assert.match(refusal(judge({ method: "POST", url: `/v1.54/containers/${name}/${verb}` })), /not interrupted from the Settings service: the updater stops itself/, verb);
  for (const [method, path] of [["POST", "restart"], ["POST", "pause"], ["POST", "unpause"], ["POST", "update"], ["POST", "rename?name=assistant-pages"], ["POST", "attach?stream=1&stdin=1"], ["POST", "resize?h=1&w=1"], ["GET", "top"], ["GET", "archive?path=/"], ["PUT", "archive?path=/"], ["POST", "start2"], ["GET", "start"], ["POST", "json"], ["POST", ""], ["PUT", ""]]) {
    assert.match(refusal(judge({ method, url: `/v1.54/containers/${name}${path ? `/${path}` : ""}` })), /is not a call an updater makes|not interrupted/, `${method} ${path}`);
  }
  // The verdict is the same wherever the daemon's version prefix is, and for the name spelt with escapes.
  assert.match(refusal(judge({ method: "POST", url: `/containers/${name}/exec` })), /never exec'd into/);
  assert.match(refusal(judge({ method: "POST", url: `/v1.54/containers/${name.replace("update", "%75pdate")}/kill` })), /not interrupted/);
  // By the id the guard saw the daemon hand out, the same; by an id it did not see, the project's rules (a bare id they cannot resolve) refuse.
  const id = "b".repeat(64);
  const policy = fresh();
  assert.match(judge({ method: "POST", url: `/v1.54/containers/${id}/kill` }, policy).reason, /bare id the guard could not resolve/);
  policy.ids.set(id, name);
  assert.deepEqual(judge({ method: "POST", url: `/v1.54/containers/${id}/start` }, policy), { allow: true, owns: { ...owns, name: id } });
  assert.match(refusal(judge({ method: "POST", url: `/v1.54/containers/${id}/kill` }, policy)), /not interrupted/);
  assert.match(refusal(judge({ method: "POST", url: `/v1.54/containers/${id}/exec`, body: { Cmd: ["sh"] } }, policy)), /never exec'd into/);
  // An exec created before this guard saw the updater cannot start: its id is not one this policy let be created.
  assert.equal(judge({ method: "POST", url: `/v1.54/exec/${"c".repeat(64)}/start`, body: { Detach: true } }).allow, false);
});

test("a verb on any other container is judged by the rules that were there before, not by the updater's", () => {
  const stop = judge({ method: "POST", url: "/v1.54/containers/assistant-mongo/stop" });
  assert.equal(stop.allow, true);
  assert.deepEqual(stop.owns.label, ["com.docker.compose.project", "librechat"]);
  for (const name of ["assistant-mongo", "assistant-updates", "assistant-backup-0123456789abcdef"]) {
    const verdict = judge({ method: "POST", url: `/v1.54/containers/${name}/exec`, body: { Cmd: ["sh"] } });
    assert.doesNotMatch(verdict.reason ?? "", /updater/, name);
  }
  // The backup's containers are still the backup's: an updater's refusal of stop does not reach them.
  assert.equal(judge({ method: "POST", url: "/v1.54/containers/assistant-backup-0123456789abcdef/stop" }, fresh({ ...ENV, DOCKER_GUARD_BACKUP_IMAGE: IMAGE })).allow, true);
});
