// LOR-778: the throwaway containers a backup starts, and the fixed set of commands they run. Two kinds, and nothing else:
//
//   - a volume read: the files of one volume of the project (or a browser profile's) as a tar on the container's stdout, the volume mounted read-only, as root with
//     the one capability that lets root read a file another user made 0600;
//   - a directory helper: one step of writing, listing or pruning the copies in the directory the owner chose, that directory the one read-write bind, as the services' user.
//
// Both are named `assistant-backup-<16 hex>` and labelled `com.assistant.backup=true`. The Settings service reaches the daemon only through a guard
// (`packages/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=settings`), and that guard allows exactly these shapes: it imports this file, so the argument list a backup builds and the shape the
// guard accepts are one definition, and a command added here is a command the guard knows about only by being written here.
import { randomBytes } from "node:crypto";
import { ARCHIVE_NAME } from "./manifest.mjs";

export const HELPER_PREFIX = "assistant-backup-";
export const HELPER_LABEL = "com.assistant.backup";
export const HELPER_NAME = /^assistant-backup-[0-9a-f]{16}$/;
/** Where the volume is mounted in a volume read, and where the backup directory is in a directory helper. */
export const VOLUME_AT = "/vol";
export const TARGET_AT = "/d";

export const newHelperName = () => `${HELPER_PREFIX}${randomBytes(8).toString("hex")}`;

/** The command of a volume read: tar of the whole volume to stdout. */
export const VOLUME_READ = ["-C", VOLUME_AT, "--numeric-owner", "-cf", "-", "--", "."];

const oneArchive = (args) => args.length === 1 && ARCHIVE_NAME.test(args[0]);

/**
 * The commands a directory helper runs, by name. `script` is run as `sh -c <script> sh <args...>`; `args` says what the arguments may be; `stdin` whether the
 * container reads its standard input (the bytes of a copy).
 */
export const TARGET_COMMANDS = {
  probe: { script: "touch /d/.assistant-probe && rm -f /d/.assistant-probe", args: (a) => a.length === 0, stdin: false },
  write: { script: 'umask 077 && cat > "/d/$1.part"', args: oneArchive, stdin: true },
  finish: { script: 'mv "/d/$1.part" "/d/$1"', args: oneArchive, stdin: false },
  discard: { script: 'rm -f "/d/$1.part"', args: oneArchive, stdin: false },
  list: { script: "find /d -maxdepth 1 -type f -name 'assistant-*.asbk' -printf '%f\\t%s\\t%T@\\n'", args: (a) => a.length === 0, stdin: false },
  remove: { script: 'for n in "$@"; do rm -f "/d/$n"; done', args: (a) => a.length > 0 && a.every((n) => ARCHIVE_NAME.test(n)), stdin: false },
};

/** Whether `script` and `args` are one of the fixed commands, and which. */
export function targetCommandOf(script, args, { stdin }) {
  for (const [id, spec] of Object.entries(TARGET_COMMANDS)) {
    if (spec.script === script && spec.args(args) && spec.stdin === stdin) return id;
  }
  return null;
}

const named = () => ["--name", newHelperName(), "--label", `${HELPER_LABEL}=true`];

/** `docker run` arguments for a volume read. */
export const volumeReadArgs = (volume, image) => [
  "run", "--rm", ...named(), "--network", "none", "--read-only", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH", "--security-opt", "no-new-privileges:true",
  "--mount", `type=volume,src=${volume},dst=${VOLUME_AT},readonly`, "--entrypoint", "tar", image, ...VOLUME_READ,
];

/** `docker run` arguments for one of the directory helper's commands, on the directory `dir`. */
export function targetArgs(dir, image, id, args = []) {
  const spec = TARGET_COMMANDS[id];
  if (!spec || !spec.args(args)) throw new Error(`backup: ${id} is not a command a directory helper runs, or not with these arguments`);
  return [
    "run", "--rm", ...(spec.stdin ? ["-i"] : []), ...named(), "--network", "none", "--read-only", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--mount", `type=bind,src=${dir},dst=${TARGET_AT}`, "--entrypoint", "sh", image, "-c", spec.script, "sh", ...args,
  ];
}
