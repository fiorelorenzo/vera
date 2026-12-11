// Hand-rolled argv parsing (LOR-373): four commands and a handful of flags do not need a CLI
// framework as a dependency. Every flag every command actually reads is parsed the same way
// here; a command's own runner picks only the ones it cares about, so an irrelevant flag (e.g.
// `--json` on `render`) is accepted and simply ignored rather than rejected, the same way an
// unused option on a real Unix tool usually is.
import { CliError } from "./errors.mjs";

const COMMANDS = ["render", "sync", "doctor", "up", "apply", "config", "connector", "browser", "self-monitor", "skills", "library"];
const RENDER_TARGETS = ["librechat", "env", "compose", "avatars", "all"];
// LOR-529: the operator's two levers on a tenant's browsers.
const BROWSER_SUBCOMMANDS = ["reset", "token"];
// LOR-634: the operator's side of the versioned tenant configuration (the head's Settings area is the other).
const CONFIG_SUBCOMMANDS = ["export", "import", "history", "undo"];
// LOR-834: the operator's move of the hand-written database servers to the catalog's PostgreSQL connector.
const CONNECTOR_SUBCOMMANDS = ["migrate-postgres"];
// LOR-920: the operator's one step after the skills moved into each person's library: delete the head's database copies of the personal skills, for the people whose copy is complete.
const SKILLS_SUBCOMMANDS = ["forget-database-copies"];
// LOR-925: the operator's import of a skills corpus into one person's library.
const LIBRARY_SUBCOMMANDS = ["import"];

function usage() {
  return (
    "usage: assistant <render [librechat|env|compose|avatars|all]|sync|doctor|up> --tenant <id> [--out <dir>] [--compose <path>] [--write] [--record] [--json] [--dry-run] [--offline] [--preflight]\n" +
    "       assistant apply --tenant <id> --class <sync|render|doctor> [--roles] [--skip-doctor] [--skip-sync] [--compose <path>] [--dry-run]\n" +
    "       assistant config <export|import|history|undo> --tenant <id> [--file <path>] [--commit <id>] [--as <email>] [--limit <n>] [--json] [--dry-run]\n" +
    "       assistant connector migrate-postgres --tenant <id> [--as <email>] [--dry-run]\n" +
    "       assistant skills forget-database-copies --tenant <id> [--dry-run] [--discard-files]\n" +
    "       assistant library import --tenant <id> --person <email> --from <dir> [--machine <id> --machine-skills <a,b,c>] [--notes <file>] [--dry-run]\n" +
    "       assistant browser <reset|token> --tenant <id> [--voice <name>]\n" +
    "       assistant self-monitor --tenant <id> [--compose <path>] [--json]\n" +
    "       assistant vault status --tenant <id> [--json]\n" +
    "       assistant vault rekey --tenant <id> [--same-key] [--drop-old] [--json]\n" +
    "       assistant vault drop-old-keys --tenant <id>\n" +
    "       assistant backup|restore ...   (their own options: assistant backup --help)\n" +
    "       assistant version|update|rollback ...   (their own options: assistant update --help)"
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
    // `doctor --offline` (LOR-408): skips every check that needs live infrastructure (the
    // tunnel fetch, systemctl, docker compose, the OIDC issuer) for a tenant that has not
    // been stood up yet, replacing each with a "skipped (offline)" line rather than a real
    // failure a brand-new tenant could never pass. Only `doctor` reads this; every other
    // command ignores it like any other flag it does not care about.
    offline: false,
    // `browser reset|token --voice <name>`: the voice whose browser the operator's lever acts on.
    voice: undefined,
    // `skills forget-database-copies --discard-files` (LOR-920): also delete the files of a personal skill the library copy could not carry.
    discardFiles: false,
    // `library import --person <email> --from <dir> [--machine <id> --machine-skills <a,b,c>] [--notes <file>]` (LOR-925): whose library, which corpus, the machine its machine-specific skills and notes are for.
    person: undefined,
    from: undefined,
    machine: undefined,
    machineSkills: undefined,
    notes: undefined,
    // `apply --class sync|render [--roles]` (LOR-634): what the Settings service asks the host to do after a change.
    // `render --preflight`: render everything except the credentials, to see whether a change would render.
    class: undefined,
    roles: false,
    preflight: false,
    skipDoctor: false,
    skipSync: false,
    // `config import|history|undo` (LOR-634): the file to import, the version to undo, who is credited.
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
      case "--discard-files":
        flags.discardFiles = true;
        break;
      case "--person":
        flags.person = requireValue(rest, ++i, arg);
        break;
      case "--from":
        flags.from = requireValue(rest, ++i, arg);
        break;
      case "--machine":
        flags.machine = requireValue(rest, ++i, arg);
        break;
      case "--machine-skills":
        flags.machineSkills = requireValue(rest, ++i, arg).split(",").map((s) => s.trim()).filter(Boolean);
        break;
      case "--notes":
        flags.notes = requireValue(rest, ++i, arg);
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
  } else if (command === "connector") {
    subcommand = positionals[0];
    if (!CONNECTOR_SUBCOMMANDS.includes(subcommand)) {
      throw new CliError(`connector: unknown subcommand "${subcommand ?? ""}" (expected "${CONNECTOR_SUBCOMMANDS.join(", ")}").\n${usage()}`);
    }
    if (positionals.length > 1) throw new CliError(`connector ${subcommand}: unexpected argument "${positionals[1]}".\n${usage()}`);
  } else if (command === "skills") {
    subcommand = positionals[0];
    if (!SKILLS_SUBCOMMANDS.includes(subcommand)) {
      throw new CliError(`skills: unknown subcommand "${subcommand ?? ""}" (expected "${SKILLS_SUBCOMMANDS.join(", ")}").\n${usage()}`);
    }
    if (positionals.length > 1) throw new CliError(`skills ${subcommand}: unexpected argument "${positionals[1]}".\n${usage()}`);
  } else if (command === "library") {
    subcommand = positionals[0];
    if (!LIBRARY_SUBCOMMANDS.includes(subcommand)) {
      throw new CliError(`library: unknown subcommand "${subcommand ?? ""}" (expected "${LIBRARY_SUBCOMMANDS.join(", ")}").\n${usage()}`);
    }
    if (positionals.length > 1) throw new CliError(`library ${subcommand}: unexpected argument "${positionals[1]}".\n${usage()}`);
    if (!flags.person) throw new CliError(`library import: --person <email> is required.\n${usage()}`);
    if (!flags.from) throw new CliError(`library import: --from <dir> is required.\n${usage()}`);
  } else if (command === "apply") {
    if (!["sync", "render", "doctor"].includes(flags.class)) throw new CliError(`apply: --class must be sync, render or doctor.\n${usage()}`);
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
