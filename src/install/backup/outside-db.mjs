// `psql`, `pg_dump` and `pg_restore` against an outside database, each in a throwaway container of Postgres's own image: Hindsight's carries no client tool once its database is not its
// own (the bundled one's are unpacked into the volume by the server they belong to). The connection is in the client's environment by name (`databaseEnv`), so no command line holds the
// password. The container sits on Hindsight's bridge and so reaches what Hindsight reaches. Pure: these are the arguments of `docker`.
import { basename, dirname } from "node:path";
import { HINDSIGHT_NETWORK } from "../../services/memory-gate/hindsight-compose.mjs";

/** Pinned by digest; its `pg_dump` reads servers up to its own major. */
export const POSTGRES_CLIENT_IMAGE = "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5";
export const CLIENT_MAJOR = 18;

const VARIABLES = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE"];

const client = (tool, user, volumes, args) => [
  "run", "--rm", "--network", HINDSIGHT_NETWORK.name, "--user", user, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
  ...volumes.flatMap((volume) => ["-v", volume]), ...VARIABLES.flatMap((name) => ["-e", name]), "--entrypoint", tool, POSTGRES_CLIENT_IMAGE, ...args,
];

/** Prints `<size in bytes>|<server_version_num>`: that the database answers, how much a dump of it could be, and whether these tools can take one. */
export const probeDatabaseArgs = (user) => client("psql", user, [], ["--no-psqlrc", "--tuples-only", "--no-align", "--set=ON_ERROR_STOP=1", "--command=select pg_database_size(current_database()), current_setting('server_version_num')"]);

/** The whole database into `file`, which the client writes through a mount of the file's directory. */
export const dumpToFileArgs = (file, user) => client("pg_dump", user, [`${dirname(file)}:/dump`], ["--format=custom", "--no-owner", "--no-acl", `--file=/dump/${basename(file)}`]);

/**
 * Empties the database with the application's own role: everything it owns, and `public` made again where it owned that too. An extension an administrator made (pgvector, which the
 * role cannot create) stays, which is why nothing here drops one by name.
 */
export const emptyDatabaseArgs = (user) => client("psql", user, [], ["--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", "--command=DROP OWNED BY CURRENT_USER; CREATE SCHEMA IF NOT EXISTS public;"]);

/**
 * Loads the dump in `file` into an emptied database, in one transaction, so a dump that does not load leaves it empty. No `--clean` and no comments: both are refused to a role that
 * does not own pgvector.
 */
export const loadFileArgs = (file, database, user) => client("pg_restore", user, [`${dirname(file)}:/dump:ro`], ["--no-owner", "--no-acl", "--no-comments", "--exit-on-error", "--single-transaction", `--dbname=${database}`, `/dump/${basename(file)}`]);
