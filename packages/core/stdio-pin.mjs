// LOR-1161: a stdio server that runs a package from a registry (`npx -y mcp-discord`) is a download at every start of the head, of whatever version is newest that day, into a cache that
// the head's own concurrent starts of that server share: an update that started the next head and synced the agents through it failed with `ERR_MODULE_NOT_FOUND` under
// `/home/node/.npm/_npx/` (the update to 0.1.0-rc.76, 2026-12-03), a start finding the half of a package another had begun to write. The tenant file therefore has to name the version, and
// the head's image carries the package already (`deploy/overlay`, `warm-npx.mjs`), so no start downloads anything.
//
// This module reads a stdio entry's `command` and `args` the way the package runners read them: which of the arguments names the package, and whether it names one version of it.
import { basename } from "node:path";

/** Options that take a value (so the value is not mistaken for the package), per runner. A flag not listed is taken to have none. */
const NPX_VALUE_OPTIONS = new Set(["-c", "--call", "-w", "--workspace", "--registry", "--cache", "--userconfig", "--loglevel", "--prefix", "--node-options", "--package", "-p"]);
const BUNX_VALUE_OPTIONS = new Set(["--package", "-p", "--registry", "--cwd", "--config", "-c", "--install", "--preload", "-r", "--port"]);
const PNPM_DLX_VALUE_OPTIONS = new Set(["--package", "-p", "--allow-build", "--config", "--reporter"]);
const PNPM_GLOBAL_VALUE_OPTIONS = new Set(["-C", "--dir", "--filter", "-F", "--config", "--reporter", "--loglevel", "--workspace-dir"]);
const UVX_VALUE_OPTIONS = new Set([
  "--from", "--with", "--with-editable", "--with-requirements", "--python", "-p", "--index", "--default-index", "--index-url", "-i", "--extra-index-url", "--find-links", "-f",
  "--constraints", "-c", "--overrides", "--build-constraints", "-b", "--env-file", "--refresh-package", "--reinstall-package", "--upgrade-package", "-P", "--resolution",
  "--prerelease", "--index-strategy", "--keyring-provider", "--config-file", "--directory", "--project", "--cache-dir", "--color", "--exclude-newer", "--link-mode",
  "--no-build-package", "--no-binary-package", "--python-platform", "--torch-backend", "--fork-strategy", "--allow-insecure-host", "--exclude-newer-package", "--lfs",
]);
const PIPX_VALUE_OPTIONS = new Set(["--spec", "--python", "--pip-args", "--index-url", "-i", "--fetch-missing-python", "--verbose"]);

/**
 * The runners, each by how it is started. `skip` is how many leading arguments are the runner's own subcommand (`pnpm dlx`, `pipx run`).
 * `primary` options name the package themselves (and then the first positional argument is the command to run, not a package); `extra` options name a package more.
 * `ecosystem` says what a pin looks like: an npm version (`name@1.2.3`) or a Python one (`name==1.2.3`, and `name@1.2.3` for uvx).
 */
const RUNNERS = [
  { id: "npx", match: (cmd) => cmd === "npx", subcommand: null, values: NPX_VALUE_OPTIONS, primary: ["--package", "-p"], extra: [], ecosystem: "npm", atVersion: true, cacheable: true },
  { id: "npm exec", match: (cmd) => cmd === "npm", subcommand: ["exec", "x"], values: NPX_VALUE_OPTIONS, primary: ["--package", "-p"], extra: [], ecosystem: "npm", atVersion: true, cacheable: true },
  { id: "pnpm dlx", match: (cmd) => cmd === "pnpm", subcommand: ["dlx"], values: PNPM_DLX_VALUE_OPTIONS, globalValues: PNPM_GLOBAL_VALUE_OPTIONS, primary: ["--package", "-p"], extra: [], ecosystem: "npm", atVersion: true },
  { id: "pnpm dlx", match: (cmd) => cmd === "pnpx", subcommand: null, values: PNPM_DLX_VALUE_OPTIONS, primary: ["--package", "-p"], extra: [], ecosystem: "npm", atVersion: true },
  { id: "bunx", match: (cmd) => cmd === "bunx", subcommand: null, values: BUNX_VALUE_OPTIONS, primary: ["--package", "-p"], extra: [], ecosystem: "npm", atVersion: true },
  { id: "uvx", match: (cmd) => cmd === "uvx", subcommand: null, values: UVX_VALUE_OPTIONS, primary: ["--from"], extra: ["--with"], ecosystem: "python", atVersion: true },
  { id: "pipx run", match: (cmd) => cmd === "pipx", subcommand: ["run"], values: PIPX_VALUE_OPTIONS, primary: ["--spec"], extra: [], ecosystem: "python", atVersion: false },
];

const FULL_COMMIT = /(?<![0-9a-fA-F])(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})(?![0-9a-fA-F])/;
/** A spec that is a place and not a registry name: a URL, a git remote, or a hosting shorthand (`user/repo#ref`, `github:user/repo#ref`). */
const LOCATION = /^(?:[a-z][a-z0-9+.-]*:|git@|[\w.-]+\/[\w.-]+(?:#.*)?$)/i;
const LOCAL_PATH = /^(?:\.{1,2}(?:\/|$)|\/|~\/|file:)/;
const NPM_EXACT = /^(?:@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;
const PY_VERSION = String.raw`\d+(?:\.\d+)*(?:[._-]?(?:a|b|c|rc|alpha|beta|pre|preview|post|rev|r|dev)\.?\d*)*(?:\+[\w.]+)?`;
const PY_EXACT = new RegExp(String.raw`^[A-Za-z0-9][\w.-]*(?:\[[\w,.\s-]+\])?==${PY_VERSION}$`);
const PY_EXACT_AT = new RegExp(String.raw`^[A-Za-z0-9][\w.-]*(?:\[[\w,.\s-]+\])?@${PY_VERSION}$`);

/**
 * The runner a stdio entry starts and the arguments after its own subcommand, or null when the command is no package runner.
 *
 * @param {string} command
 * @param {string[]} args
 */
function runnerOf(command, args) {
  const cmd = basename(String(command));
  for (const runner of RUNNERS) {
    if (!runner.match(cmd)) continue;
    if (!runner.subcommand) return { runner, rest: args };
    // `pnpm --silent dlx ...`: pnpm's own options may come before the subcommand.
    let i = 0;
    while (i < args.length && args[i].startsWith("-")) i += !args[i].includes("=") && runner.globalValues?.has(args[i]) ? 2 : 1;
    if (args[i] !== undefined && runner.subcommand.includes(args[i])) return { runner, rest: args.slice(i + 1) };
  }
  return null;
}

/**
 * The package specs a runner would fetch, as written: the values of its package options, or, with none, the first argument that is not an option.
 * An option after that argument belongs to the program it starts, not to the runner.
 */
function specsOf({ runner, rest }) {
  const primary = [];
  const extra = [];
  let positional = null;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "--") {
      positional = rest[i + 1] ?? null;
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positional = token;
      break;
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    let value = eq === -1 ? null : token.slice(eq + 1);
    if (value === null && runner.values.has(name)) value = rest[++i] ?? null;
    if (value === null) continue;
    if (runner.primary.includes(name)) primary.push(value);
    else if (runner.extra.includes(name)) extra.push(value);
  }
  return [...(primary.length ? primary : positional === null ? [] : [positional]), ...extra];
}

/** Whether one spec names exactly one version (a registry name with `@1.2.3`/`==1.2.3`) or one commit (a location carrying a full commit id), or names nothing that is downloaded (a path). */
function isPinned(spec, runner) {
  if (LOCAL_PATH.test(spec)) return true;
  if (LOCATION.test(spec) || /\s@\s/.test(spec)) return FULL_COMMIT.test(spec);
  if (runner.ecosystem === "npm") return NPM_EXACT.test(spec);
  return PY_EXACT.test(spec) || (runner.atVersion && PY_EXACT_AT.test(spec));
}

/** The package's own name in a spec, for the message: without its version or tag. */
function nameOf(spec, runner) {
  if (runner.ecosystem === "npm") return /^(@[^/@]+\/)?[^@/]+/.exec(spec)?.[0] ?? spec;
  return /^[A-Za-z0-9][\w.-]*/.exec(spec)?.[0] ?? spec;
}

function advice(spec, runner) {
  if (LOCATION.test(spec) || /\s@\s/.test(spec)) return `pin the location to a full commit (40 hexadecimal characters, as \`...#<commit>\` or \`...@<commit>\`), never a branch or a tag`;
  const name = nameOf(spec, runner);
  if (runner.ecosystem === "npm") return `write it as \`${name}@<version>\` with the exact version (\`npm view ${name} version\` prints the newest; a range, \`latest\` or a bare name are not pins)`;
  return `write it as \`${name}==<version>\` with the exact version (\`${name}@<version>\` for uvx), never a range or \`latest\``;
}

/**
 * What is wrong with a stdio entry's package, or null: the entry runs no package from a registry, or every package it runs is pinned.
 *
 * @param {string} serverName
 * @param {string} command
 * @param {string[]} args
 * @returns {string | null} a message that says how to pin it
 */
export function unpinnedStdioPackage(serverName, command, args) {
  const found = runnerOf(command, args);
  if (!found) return null;
  for (const spec of specsOf(found)) {
    if (isPinned(spec, found.runner)) continue;
    const call = `${basename(String(command))}${found.runner.subcommand ? ` ${found.runner.subcommand[0]}` : ""}`;
    return `server "${serverName}": stdio runs \`${call}\` on "${spec}", a package with no exact version, so each start of the head downloads whatever is newest that day and the starts that overlap write into one cache and can read half a package (LOR-1161). Pin it in \`transport.args\`: ${advice(spec, found.runner)}. A git or tarball URL pinned to a full commit is accepted too`;
  }
  return null;
}

/**
 * The package sets of a tenant's servers that `npx` (or `npm exec`) fetches: one list of specs per distinct invocation (npm keys its `_npx` cache by the whole list), so the head's image can fetch each
 * once, when it is built (`deploy/overlay/mcp/warm-npx.mjs`). A path is not fetched, and a runner other than npm's is not in the head's image.
 *
 * @param {{ servers?: Array<{ transport: { kind: string, command?: string, args?: string[] } }> }} tenant
 * @returns {string[][]} each set once
 */
export function npxPackageSets(tenant) {
  const sets = new Map();
  for (const server of tenant.servers ?? []) {
    if (server.transport.kind !== "stdio") continue;
    const found = runnerOf(server.transport.command, server.transport.args ?? []);
    if (!found?.runner.cacheable) continue;
    const specs = specsOf(found).filter((spec) => !LOCAL_PATH.test(spec));
    if (specs.length) sets.set(specs.join("\n"), specs);
  }
  return [...sets.values()];
}
