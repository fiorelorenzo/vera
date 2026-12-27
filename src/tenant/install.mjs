// Install-time settings: what belongs to the box a deployment runs on, never to a tenant and
// never to the product's code. Every value has a neutral default under the XDG config home and
// one environment variable that overrides it; a box that keeps these elsewhere sets them once in
// `install.env` (below) or in the environment, and nothing in this repo names where.
//
//   VERA_CONFIG_HOME   where the box's Vera config lives (default `$XDG_CONFIG_HOME/vera`,
//                           `~/.config/vera`)
//   VERA_TENANTS_ROOT  the directory holding one `<tenant id>/tenant.yaml` per tenant. Its own
//                           repository (the tenants are private to their owner), never a part of this
//                           one (default `<config home>/tenants`)
//   VERA_CLIENTS_DIR   the directory a tenant's credential files live under, one subdirectory
//                           per tenant (default `<config home>/credentials`)
//   VERA_SUBSCRIPTION_PROXY_PORT  the loopback port of the subscription proxy (the Claude and ChatGPT plans the head's `subscription`
//                           providers spend, docs/operate/subscription-proxy.md; default `DEFAULT_SUBSCRIPTION_PROXY_PORT`)
//   VERA_TENANT_DIR    one tenant's own directory, when a process serves exactly that one: it
//                           wins over the tenants root (the compose project's services set it)
//
// `install.env` (`<config home>/install.env`, `KEY=value` lines, `#` comments, an optional leading
// `export`, one pair of surrounding quotes stripped) is read by the CLI's entry point and by every
// other entry point through `loadInstallEnv` below (a variable already in the environment is never
// overwritten). A leading `~` or `$HOME` in a value is expanded for the processes that go through it; a container does not expand
// them, so write absolute paths in it.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SUBSCRIPTION_PROXY_PORT } from "../providers/subscription-proxy.mjs";

/**
 * Where the settings of the tenant this installation serves are kept and changed: the tenant folder with its git history
 * (`file`, the default), or the database (`database`, `VERA_SETTINGS_SOURCE`; the folder then follows it).
 * @returns {"file" | "database"}
 */
export function settingsSource(env = process.env) {
  const value = env.VERA_SETTINGS_SOURCE || "file";
  if (value !== "file" && value !== "database") throw new Error(`VERA_SETTINGS_SOURCE "${value}" is neither file nor database`);
  return value;
}

/** `$VERA_CONFIG_HOME`, else `$XDG_CONFIG_HOME/vera`, else `~/.config/vera`. */
export function configHome(env = process.env, home = homedir()) {
  if (env.VERA_CONFIG_HOME) return env.VERA_CONFIG_HOME;
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "vera");
}

/** The directory that holds one subdirectory per tenant. */
export function tenantsRoot(env = process.env, home = homedir()) {
  return env.VERA_TENANTS_ROOT || join(configHome(env, home), "tenants");
}

/** One tenant's directory: `VERA_TENANT_DIR` when set, else `<tenants root>/<id>`. */
export function tenantDirFor(tenantId, env = process.env, home = homedir()) {
  return env.VERA_TENANT_DIR || join(tenantsRoot(env, home), tenantId);
}

/** The directory the tenants' credential files live under (one subdirectory per tenant). */
export function clientsDir(env = process.env, home = homedir()) {
  return env.VERA_CLIENTS_DIR || join(configHome(env, home), "credentials");
}

/** The loopback port of the subscription proxy: `VERA_SUBSCRIPTION_PROXY_PORT`, else `DEFAULT_SUBSCRIPTION_PROXY_PORT`. */
export function subscriptionProxyPort(env = process.env) {
  const value = env.VERA_SUBSCRIPTION_PROXY_PORT;
  if (value === undefined || value === "") return DEFAULT_SUBSCRIPTION_PROXY_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`VERA_SUBSCRIPTION_PROXY_PORT "${value}" is not a port number`);
  return port;
}

/** The path of `<config home>/install.env`. */
export function installEnvFile(env = process.env, home = homedir()) {
  return join(configHome(env, home), "install.env");
}

/** A leading `~`, `~/`, `$HOME` or `${HOME}` in `value`, replaced by `home`; anything else unchanged. */
export function expandHome(value, home = homedir()) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  const m = value.match(/^\$\{?HOME\}?(\/.*)?$/);
  return m ? join(home, m[1] ?? "") : value;
}

function parseInstallEnv(text) {
  const entries = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    if (/^[A-Z][A-Z0-9_]*$/.test(key)) entries.push([key, value]);
  }
  return entries;
}

/**
 * Reads `<config home>/install.env` into `env` without overwriting anything already there.
 * Returns the keys it set. A missing file is the normal case, not an error.
 */
export function loadInstallEnv(env = process.env, home = homedir()) {
  const file = installEnvFile(env, home);
  if (!existsSync(file)) return [];
  const set = [];
  for (const [key, value] of parseInstallEnv(readFileSync(file, "utf8"))) {
    if (key in env) continue;
    env[key] = expandHome(value, home);
    set.push(key);
  }
  return set;
}
