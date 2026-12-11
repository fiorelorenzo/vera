// LOR-779: the one container an in-place update starts, and the exact shape of it. "Update now" in Settings cannot run an update itself: it replaces the very
// services it runs in. So the Settings service asks its Docker guard (`packages/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=settings`) for one throwaway container of the
// install's services image, which runs `assistant update` (or `assistant rollback`) against the install's root and outlives the services it restarts.
//
// That container mounts the daemon's own socket and the install's whole root: it is the one place the guard hands a container the daemon's socket, so the shape is pinned
// to the letter. The guard imports this file and judges a create body with `updaterCreateProblem`; the Settings service builds its `docker run` with `updaterArgs`. The
// argument list a caller builds and the shape the guard accepts are one definition: a flag added here is a flag the guard knows only by being written here.
import { randomBytes } from "node:crypto";

export const UPDATER_PREFIX = "assistant-update-";
export const UPDATER_LABEL = "com.assistant.update";
export const UPDATER_NAME = /^assistant-update-[0-9a-f]{16}$/;
/** The release version a rollback or an update names: `1.2.3`, or `1.2.3-rc.1`. */
export const UPDATER_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
export const UPDATER_USER = "1000:1000";
export const DOCKER_SOCKET = "/var/run/docker.sock";

/** What an updater container is, said in every refusal of a create. */
const WHAT = "an updater container is one throwaway container of the install's services image that runs `assistant update` or `assistant rollback` for this install and nothing else";

/** `reason`, and what an updater container is. */
export const updaterWhy = (reason) => `${reason}: ${WHAT}`;

export const updaterName = (random16hex = randomBytes(8).toString("hex")) => {
  const name = `${UPDATER_PREFIX}${random16hex}`;
  if (!UPDATER_NAME.test(name)) throw new Error(`update: ${JSON.stringify(name)} is not an updater container name (${UPDATER_PREFIX}<16 hex>)`);
  return name;
};

/** The reason `root` is not a path an updater is given, or `null`: absolute, normalised, not `/`, no character a bind or a command line could read as more than a path. */
function rootProblem(root) {
  if (typeof root !== "string" || !/^\/[A-Za-z0-9._\/-]*$/.test(root)) return `root ${JSON.stringify(root)} is not an absolute path of plain characters`;
  if (root === "/" || root.endsWith("/") || root.includes("//") || root.split("/").some((part) => part === "." || part === "..")) return `root ${JSON.stringify(root)} is not a normalised path below /`;
  return null;
}

const tenantProblem = (tenant) => (typeof tenant === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tenant) ? null : `tenant ${JSON.stringify(tenant)} is not a tenant id`);
const gidProblem = (gid) => (typeof gid === "string" && /^\d+$/.test(gid) ? null : `group ${JSON.stringify(gid)} is not a numeric group id`);

/** The command after the image. `to` (an update's target release) is for `update` only. @throws {Error} when an input is not one an updater takes. */
export function updaterCommand({ kind, root, tenant, to }) {
  if (kind !== "update" && kind !== "rollback") throw new Error(`update: ${JSON.stringify(kind)} is not a command an updater runs (update or rollback)`);
  const bad = rootProblem(root) ?? tenantProblem(tenant);
  if (bad) throw new Error(`update: ${bad}`);
  if (to !== undefined && to !== null) {
    if (kind !== "update") throw new Error("update: a rollback takes no target version");
    if (typeof to !== "string" || !UPDATER_VERSION.test(to)) throw new Error(`update: ${JSON.stringify(to)} is not a release version`);
  }
  return ["node", "packages/cli/bin/assistant.mjs", kind, "--from-settings", "--root", root, "--tenant", tenant, ...(to ? ["--to", to] : [])];
}

/** The environment, as `KEY=VALUE` in the one order the updater is given. */
export function updaterEnv({ root, gid }) {
  const bad = rootProblem(root) ?? gidProblem(String(gid));
  if (bad) throw new Error(`update: ${bad}`);
  return [`HOME=${root}/admin`, `ASSISTANT_SVC_HOME=${root}/home`, `ASSISTANT_ROOT=${root}`, `ASSISTANT_REPO_ROOT=${root}/product`, `DOCKER_GID=${gid}`];
}

/** The two binds, in order: the install's root at its own path, and the daemon's socket. */
export const updaterBinds = (root) => [`${root}:${root}`, `${DOCKER_SOCKET}:${DOCKER_SOCKET}`];

/** The HostConfig an updater is created with (what the docker CLI sends for `updaterArgs`, in the fields that carry a value). */
export function updaterHostConfig({ root, gid }) {
  const bad = rootProblem(root) ?? gidProblem(String(gid));
  if (bad) throw new Error(`update: ${bad}`);
  return { Binds: updaterBinds(root), NetworkMode: "host", AutoRemove: true, GroupAdd: [String(gid)] };
}

/** `docker run` arguments for an updater. */
export function updaterArgs({ name, image, root, tenant, gid, kind, to }) {
  if (typeof name !== "string" || !UPDATER_NAME.test(name)) throw new Error(`update: ${JSON.stringify(name)} is not an updater container name (${UPDATER_PREFIX}<16 hex>)`);
  if (typeof image !== "string" || !/^\S+$/.test(image)) throw new Error("update: the updater needs the services image");
  const cmd = updaterCommand({ kind, root, tenant, to });
  const env = updaterEnv({ root, gid });
  return [
    "run", "-d", "--rm", "--name", name, "--label", `${UPDATER_LABEL}=true`, "--network", "host", "--user", UPDATER_USER, "--group-add", String(gid),
    ...updaterBinds(root).flatMap((bind) => ["-v", bind]),
    ...env.flatMap((e) => ["-e", e]),
    image, ...cmd,
  ];
}

// What the docker CLI sends beside what is checked below: the zero of a flag that was not given. A map keyed by the caller (`Tmpfs`, `PortBindings`, `Volumes`, `Sysctls`) is
// never zero while it has a key, even one whose value is empty: `{ "/t": "" }` is a tmpfs. Only the CLI's own structs (a log config, a restart policy) are zero by their values.
const STRUCT_KEYS = new Set(["Type", "Config", "Name", "MaximumRetryCount", "EndpointsConfig"]);
const zero = (v) => v === null || v === undefined || v === false || v === 0 || v === -1 || v === "" || (Array.isArray(v) && v.every(zero)) || (isObject(v) && Object.entries(v).every(([k, x]) => STRUCT_KEYS.has(k) && zero(x)));
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The fields that may hold a value, spelt exactly; every other field of the body, at the top and in HostConfig, must hold the zero the CLI sends for a flag not given.
const TOP_VALUED = new Set(["Image", "User", "Env", "Cmd", "Labels", "HostConfig"]);
const HOST_VALUED = new Set(["Binds", "NetworkMode", "AutoRemove", "GroupAdd", "RestartPolicy"]);

/**
 * One container-create body against the updater's shape. `image`, `root` and `tenant` are the guard's own configuration.
 * @returns {string | null} the reason it is refused, or `null`.
 */
export function updaterCreateProblem({ body, image, root, tenant }) {
  const why = updaterWhy;
  const configured = rootProblem(root) ?? tenantProblem(tenant) ?? (typeof image === "string" && /^\S+$/.test(image) ? null : "no services image is configured");
  if (configured) return why(`this guard's update configuration is unusable (${configured})`);
  if (!isObject(body)) return why("the create body is not an object");
  for (const key of Object.keys(body)) if (!TOP_VALUED.has(key) && !zero(body[key])) return why(`field ${key} must be empty`);
  if (body.Image !== image) return why(`image ${JSON.stringify(body.Image)} is not the install's services image ${image}`);
  if (body.User !== UPDATER_USER) return why(`the user is ${UPDATER_USER}`);
  const labels = body.Labels;
  if (!isObject(labels) || Object.keys(labels).length !== 1 || labels[UPDATER_LABEL] !== "true") return why(`it carries the label ${UPDATER_LABEL}=true and no other`);
  const host = body.HostConfig;
  if (!isObject(host)) return why("HostConfig is not an object");
  if (host.Privileged) return why("a privileged container is refused");
  for (const key of Object.keys(host)) if (!HOST_VALUED.has(key) && !zero(host[key])) return why(`host setting ${key} is refused (a capability, a device, a host namespace, a mount, a limit the updater does not set)`);
  if (host.NetworkMode !== "host") return why("it runs on the host's network");
  if (host.AutoRemove !== true) return why("it removes itself when it ends");
  if (host.RestartPolicy && !["", "no"].includes(host.RestartPolicy.Name ?? "")) return why("a restart policy is refused");
  if (!Array.isArray(host.GroupAdd) || host.GroupAdd.length !== 1 || gidProblem(host.GroupAdd[0])) return why("it adds exactly one numeric group (the daemon socket's)");
  const gid = host.GroupAdd[0];
  if (!Array.isArray(host.Binds) || !same([...host.Binds].sort(), updaterBinds(root).sort())) return why(`its binds are exactly ${updaterBinds(root).join(" and ")}`);
  // The docker CLI builds the environment and the binds from maps: the order it sends is not the order of the flags, so the set is what is pinned.
  if (!Array.isArray(body.Env) || !same([...body.Env].sort(), updaterEnv({ root, gid }).sort())) return why("its environment is exactly the five variables of the updater (HOME, ASSISTANT_SVC_HOME, ASSISTANT_ROOT, ASSISTANT_REPO_ROOT, DOCKER_GID), with this install's values");
  const cmd = body.Cmd;
  if (!Array.isArray(cmd) || cmd.some((c) => typeof c !== "string")) return why("it runs one command of the updater");
  const to = cmd.length === 10 && cmd[8] === "--to" ? cmd[9] : undefined;
  let expected;
  try {
    expected = updaterCommand({ kind: cmd[2], root, tenant, to });
  } catch (error) {
    return why(error.message.replace(/^update: /, ""));
  }
  if (!same(cmd, expected)) return why("it runs exactly `node packages/cli/bin/assistant.mjs <update|rollback> --from-settings --root <root> --tenant <tenant> [--to <version>]` for this install");
  return null;
}
