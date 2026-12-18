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
  'tool = bin + "/" + sys.argv[1]',
  'os.execve(tool, [tool, "-h", "127.0.0.1", "-p", str(info["port"]), "-U", info["username"], "-d", info["database"]] + sys.argv[2:], env)',
].join("\n");

/** What `docker exec` runs in the container: the tool, by name, with the connection filled in. */
const inContainer = (tool, args) => ["python3", "-c", RUN_TOOL, tool, ...args];

/** The whole database, every schema, as one `pg_dump` custom-format stream on stdout. A snapshot of one transaction: writes that go on while it is read are not in it, and none is half in. */
export const dumpArgs = (container = HINDSIGHT_CONTAINER) => ["exec", container, ...inContainer("pg_dump", ["--format=custom", "--no-owner"])];

/**
 * Empties the database of a Hindsight that has just migrated an empty volume: every extension and every schema but the system's, `public` made again. What the migration made is the
 * schema of the Hindsight that is running, which a dump of another release's can differ from; loaded over it, the dump would leave the newer tables and objects and bring an older
 * migration record, and the next start would not know what it found. One transaction: a failure leaves the migrated database as it was.
 */
const RESET_SQL = [
  "BEGIN;",
  "DO $$ DECLARE r record; BEGIN",
  "FOR r IN SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' LOOP EXECUTE format('DROP EXTENSION IF EXISTS %I CASCADE', r.extname); END LOOP;",
  "FOR r IN SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' LOOP EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', r.nspname); END LOOP;",
  "CREATE SCHEMA public;",
  "END $$;",
  "COMMIT;",
].join(" ");
export const resetArgs = (container = HINDSIGHT_CONTAINER) => ["exec", container, ...inContainer("psql", ["--quiet", "--set=ON_ERROR_STOP=1", `--command=${RESET_SQL}`])];

/**
 * Puts a dump into the database `resetArgs` emptied, in one transaction, so a dump that does not load leaves it empty and the restore fails (`--exit-on-error`). Reads the dump on stdin.
 */
export const restoreArgs = (container = HINDSIGHT_CONTAINER) => ["exec", "-i", container, ...inContainer("pg_restore", ["--clean", "--if-exists", "--no-owner", "--exit-on-error", "--single-transaction"])];
