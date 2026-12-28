// Hand-rolled argv parsing: four commands and a handful of flags do not need a CLI
// framework as a dependency. Every flag every command actually reads is parsed the same way
// here; a command's own runner picks only the ones it cares about, so an irrelevant flag (e.g.
// `--json` on `render`) is accepted and simply ignored rather than rejected, the same way an
// unused option on a real Unix tool usually is.
import { CliError } from "./errors.mjs";

const COMMANDS = ["render", "sync", "doctor", "up", "apply", "config", "browser", "self-monitor"];
const RENDER_TARGETS = ["librechat", "env", "compose", "avatars", "all"];
// The operator's two levers on a tenant's browsers.
const BROWSER_SUBCOMMANDS = ["reset", "token"];
// The operator's side of the versioned tenant configuration (the head's Settings area is the other).
const CONFIG_SUBCOMMANDS = ["export", "import", "history", "undo"];

function usage() {
  return (
    "usage: veractl <render [librechat|env|compose|avatars|all]|sync|doctor|up> --tenant <id> [--out <dir>] [--compose <path>] [--write] [--record] [--json] [--dry-run] [--offline] [--preflight]\n" +
    "       veractl apply --tenant <id> --class <sync|pictures|render|access|doctor> [--roles] [--skip-doctor] [--skip-sync] [--compose <path>] [--dry-run]\n" +
    "       veractl config <export|import|history|undo> --tenant <id> [--file <path>] [--commit <id>] [--as <email>] [--limit <n>] [--json] [--dry-run]\n" +
    "       veractl browser <reset|token> --tenant <id> [--voice <name>]\n" +
    "       veractl self-monitor --tenant <id> [--compose <path>] [--json]\n" +
    "       veractl vault status --tenant <id> [--json]\n" +
    "       veractl vault rekey --tenant <id> [--drop-old] [--json]\n" +
    "       veractl vault drop-old-keys --tenant <id>\n" +
    "       veractl auth sync-account|link-accounts|bind-owner --tenant <id> [--dry-run]   (company sign-in: docs/self-host/tenants.md)\n" +
    "       veractl backup|restore ...   (their own options: veractl backup --help)\n" +
    "       veractl memory move ...      (moves the memory to where tenant.yaml puts it: veractl memory --help)\n" +
    "       veractl version|update|rollback ...   (their own options: veractl update --help)"
  );
}

/**
 * @param {string[]} argv - `process.argv.slice(2)`.
 * @returns {{ command: string, subcommand?: string, target?: string, tenant: string, out?: string, compose?: string,
 *   write: boolean, record: boolean, json: boolean, dryRun: boolean, offline: boolean, voice?: string }}
 */
export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command) throw new CliError(`no command given.\n${usage()}`);
  if (!COMMANDS.includes(command)) throw new CliError(`unknown command "${command}".\n${usage()}`);

  const flags = {
    tenant: undefined,
    out: undefined,
    compose: undefined,
    write: false,
    record: false,
    json: false,
    dryRun: false,
    // `doctor --offline`: skips every check that needs live infrastructure (the
    // tunnel fetch, systemctl, docker compose, the OIDC issuer) for a tenant that has not
    // been stood up yet, replacing each with a "skipped (offline)" line rather than a real
    // failure a brand-new tenant could never pass. Only `doctor` reads this; every other
    // command ignores it like any other flag it does not care about.
    offline: false,
    // `browser reset|token --voice <name>`: the voice whose browser the operator's lever acts on.
    voice: undefined,
    // `apply --class sync|pictures|render [--roles]`: what the Settings service asks the host to do after a change.
    // `render --preflight`: render everything except the credentials, to see whether a change would render.
    class: undefined,
    roles: false,
    preflight: false,
    skipDoctor: false,
    skipSync: false,
    // `config import|history|undo`: the file to import, the version to undo, who is credited.
    file: undefined,
    commit: undefined,
    as: undefined,
    limit: undefined,
  };
  const positionals = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    switch (arg) {
      case "--tenant":
        flags.tenant = requireValue(rest, ++i, arg);
        break;
      case "--out":
        flags.out = requireValue(rest, ++i, arg);
        break;
      case "--compose":
        flags.compose = requireValue(rest, ++i, arg);
        break;
      case "--write":
        flags.write = true;
        break;
      case "--class":
        flags.class = requireValue(rest, ++i, arg);
        break;
      case "--roles":
        flags.roles = true;
        break;
      case "--skip-doctor":
        flags.skipDoctor = true;
        break;
      case "--skip-sync":
        flags.skipSync = true;
        break;
      case "--preflight":
        flags.preflight = true;
        break;
      case "--file":
        flags.file = requireValue(rest, ++i, arg);
        break;
      case "--commit":
        flags.commit = requireValue(rest, ++i, arg);
        break;
      case "--as":
        flags.as = requireValue(rest, ++i, arg);
        break;
      case "--limit":
        flags.limit = requireValue(rest, ++i, arg);
        break;
      case "--record":
        flags.record = true;
        break;
      case "--json":
        flags.json = true;
        break;
      case "--dry-run":
        flags.dryRun = true;
        break;
      case "--offline":
        flags.offline = true;
        break;
      case "--voice":
        flags.voice = requireValue(rest, ++i, arg);
        break;
      default:
        if (arg.startsWith("--")) throw new CliError(`unknown flag "${arg}".\n${usage()}`);
        positionals.push(arg);
    }
  }

  let target;
  let subcommand;
  if (command === "render") {
    target = positionals[0] ?? "all";
    if (!RENDER_TARGETS.includes(target)) {
      throw new CliError(`render: unknown target "${target}" (expected one of ${RENDER_TARGETS.join(", ")}).\n${usage()}`);
    }
    if (positionals.length > 1) throw new CliError(`render: unexpected argument "${positionals[1]}".\n${usage()}`);
  } else if (command === "browser") {
    subcommand = positionals[0];
    if (!BROWSER_SUBCOMMANDS.includes(subcommand)) {
      throw new CliError(`browser: unknown subcommand "${subcommand ?? ""}" (expected "${BROWSER_SUBCOMMANDS.join(", ")}").\n${usage()}`);
    }
    if (positionals.length > 1) throw new CliError(`browser ${subcommand}: unexpected argument "${positionals[1]}".\n${usage()}`);
  } else if (command === "config") {
    subcommand = positionals[0];
    if (!CONFIG_SUBCOMMANDS.includes(subcommand)) {
      throw new CliError(`config: unknown subcommand "${subcommand ?? ""}" (expected "${CONFIG_SUBCOMMANDS.join(", ")}").\n${usage()}`);
    }
    if (positionals.length > 1) throw new CliError(`config ${subcommand}: unexpected argument "${positionals[1]}".\n${usage()}`);
    if (subcommand === "import" && !flags.file) throw new CliError(`config import: --file <tenant.yaml> is required.\n${usage()}`);
    if (subcommand === "undo" && !flags.commit) throw new CliError(`config undo: --commit <id> is required (see config history).\n${usage()}`);
  } else if (command === "apply") {
    if (!["sync", "pictures", "render", "access", "doctor"].includes(flags.class)) throw new CliError(`apply: --class must be sync, pictures, render, access or doctor.\n${usage()}`);
    if (positionals.length > 0) throw new CliError(`apply: unexpected argument "${positionals[0]}".\n${usage()}`);
  } else if (positionals.length > 0) {
    throw new CliError(`${command}: unexpected argument "${positionals[0]}".\n${usage()}`);
  }

  if (!flags.tenant) throw new CliError(`${command}: --tenant is required.\n${usage()}`);

  return { command, subcommand, target, ...flags };
}

function requireValue(rest, index, flag) {
  const value = rest[index];
  if (value === undefined) throw new CliError(`${flag} needs a value.\n${usage()}`);
  return value;
}
