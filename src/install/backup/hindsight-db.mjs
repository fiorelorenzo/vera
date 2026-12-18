// Hindsight's database, reached from inside Hindsight's own container, which runs its Postgres (pg0, an embedded instance under `/home/hindsight/.pg0`): the dump a backup takes while Hindsight
// answers, and the load a restore makes. The client tools are the ones the instance's own installation carries, so they are always the server's version. Nothing is stopped for either.
//
// pg0 keeps how to connect (port, user, password, database) in `instances/hindsight/instance.json` of the volume, so the script reads it there: nothing is written down here, and the
// password never leaves the container (no argument, no environment of the caller).
import { HINDSIGHT_CONTAINER } from "./context.mjs";

/** `argv[1]` is the tool (`pg_dump` or `pg_restore`), the rest its arguments; the connection is added. The image's own `python3` (its venv is first on the PATH) is what the container's healthcheck runs. */
const RUN_TOOL = [
  "import glob, json, os, sys",
  'home = "/home/hindsight/.pg0"',
  'info = json.load(open(home + "/instances/hindsight/instance.json"))',
  'bin = sorted(glob.glob(home + "/installation/*/bin"))[-1]',
  'env = dict(os.environ, PGPASSWORD=info["password"])',
  'os.execve(bin + "/" + sys.argv[1], [sys.argv[1], "-h", "127.0.0.1", "-p", str(info["port"]), "-U", info["username"], "-d", info["database"]] + sys.argv[2:], env)',
].join("\n");

/** What `docker exec` runs in the container: the tool, by name, with the connection filled in. */
const inContainer = (tool, args) => ["python3", "-c", RUN_TOOL, tool, ...args];

/** The whole database, every schema, as one `pg_dump` custom-format stream on stdout. A snapshot of one transaction: writes that go on while it is read are not in it, and none is half in. */
export const dumpArgs = (container = HINDSIGHT_CONTAINER) => ["exec", container, ...inContainer("pg_dump", ["--format=custom", "--no-owner"])];

/**
 * Puts a dump back over the database of a Hindsight that has just migrated an empty volume: what the dump holds replaces what is there (`--clean`), in one transaction, so a dump that
 * does not load leaves the database as the migration made it. Reads the dump on stdin.
 */
export const restoreArgs = (container = HINDSIGHT_CONTAINER) => ["exec", "-i", container, ...inContainer("pg_restore", ["--clean", "--if-exists", "--no-owner", "--exit-on-error", "--single-transaction"])];
