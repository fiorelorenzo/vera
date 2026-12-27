// `psql`, `pg_dump` and `pg_restore` against an outside database, each in a throwaway container of Postgres's own image: Hindsight's carries no client tool once its database is not its
// own (the bundled one's are unpacked into the volume by the server they belong to). The connection is in the client's environment by name (`databaseEnv`), so no command line holds the
// password. The container sits on Hindsight's bridge and so reaches what Hindsight reaches. The arguments of `docker`, and the one check that runs them (`checkDatabase`).
import { randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { HINDSIGHT_NETWORK } from "../../services/memory-gate/hindsight-compose.mjs";
import { DATABASE_ENV, databaseEnv, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { HELPER_LABEL, newHelperName } from "./helper.mjs";

/** Pinned by digest; its `pg_dump` reads servers up to its own major. */
export const POSTGRES_CLIENT_IMAGE = "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5";
export const CLIENT_MAJOR = 18;

/** The variables a client is given its connection in (`databaseEnv`). */
export const DATABASE_VARIABLES = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE", "PGSSLROOTCERT"];
/** Who a client that mounts nothing runs as. */
const STREAM_USER = "1000:1000";
/** The dump a backup reads from the client's stdout; the settings guard allows this command and no other (`docker-guard.mjs`). */
export const DUMP_COMMAND = ["--format=custom", "--no-owner", "--no-acl", "--exclude-table=public.vera_installation"];

const client = (tool, user, args, { volumes = [], flags = [] } = {}) => [
  "run", "--rm", ...flags, "--network", HINDSIGHT_NETWORK.name, "--user", user, "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
  ...volumes.flatMap((volume) => ["-v", volume]), ...DATABASE_VARIABLES.flatMap((name) => ["-e", name]), "--entrypoint", tool, POSTGRES_CLIENT_IMAGE, ...args,
];

/** Prints `<size in bytes>|<server_version_num>`: that the database answers, how much a dump of it could be, and whether these tools can take one. */
export const probeDatabaseArgs = (user) => client("psql", user, ["--no-psqlrc", "--tuples-only", "--no-align", "--set=ON_ERROR_STOP=1", "--command=select pg_database_size(current_database()), current_setting('server_version_num')"]);

/** Prints how many memories the database holds, 0 for one Hindsight never made its tables in. */
export const countMemoriesArgs = () => client("psql", STREAM_USER, ["--no-psqlrc", "--tuples-only", "--no-align", "--set=ON_ERROR_STOP=1",
  "--command=select (xpath('/row/c/text()', query_to_xml(case when to_regclass('public.memory_units') is null then 'select 0 as c' else 'select count(*) as c from public.memory_units' end, false, true, '')))[1]::text"]);

/** The whole database on stdout, for a backup: nothing is mounted and nothing written but the stream. Named and labelled as a backup's helper, which is what the settings guard allows. */
export const dumpStreamArgs = () => client("pg_dump", STREAM_USER, DUMP_COMMAND, { flags: ["--name", newHelperName(), "--label", `${HELPER_LABEL}=true`, "--read-only"] });

/** The whole database into `file`, which the client writes through a mount of the file's directory. */
export const dumpToFileArgs = (file, user) => client("pg_dump", user, [...DUMP_COMMAND, `--file=/dump/${basename(file)}`], { volumes: [`${dirname(file)}:/dump`] });

/**
 * The mark in the database: whose memory it is and how it stands. `serving` is the only state anything serves or copies; `loading` is written before a load and `serving` after it;
 * `retired` is what a move leaves on the database it came from, whose memory is then older than the one in use. A dump leaves the table out, so a load never carries a mark along.
 */
const MARK_TABLE = [
  "CREATE TABLE IF NOT EXISTS public.vera_installation (claim text PRIMARY KEY, tenant text NOT NULL, claimed_at timestamptz NOT NULL DEFAULT now(), state text NOT NULL DEFAULT 'serving')",
  "ALTER TABLE public.vera_installation ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'serving'",
];
const STATES = ["serving", "loading", "retired"];

/**
 * What two copies of a memory have to agree on: how many memories, and every row of every table (memories with their tags, links, mental models, bank settings, pending work), the
 * mark's own table aside. Read with the settings that decide how a value is written fixed.
 */
export const DIGEST_SQL = "SET timezone = 'UTC'; SET datestyle = 'ISO, YMD'; SET intervalstyle = 'postgres'; SET extra_float_digits = 1; "
  + "SELECT (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.memory_units', false, true, '')))[1]::text || ' ' || md5(coalesce(string_agg(t.tablename || ':' || "
  // The inner query is itself a literal, so its quotes are doubled once: `string_agg(h, '' order by h), '')` when it runs.
  + "(xpath('/row/d/text()', query_to_xml(format('select count(*) || '' '' || md5(coalesce(string_agg(h, '''' order by h), '''')) as d from (select md5(r::text) as h from public.%I as r) as hashed', t.tablename), false, true, '')))[1]::text, "
  + "';' ORDER BY t.tablename), '')) FROM pg_tables t WHERE t.schemaname = 'public' AND t.tablename <> 'vera_installation'";

/** Writes this installation's mark, as `state`. `claim` is a UUID and `tenant` an id (`database-stamp.mjs`). */
export function markSql({ claim, tenant, state }) {
  if (!/^[0-9a-f-]{36}$/.test(claim) || !/^[A-Za-z0-9_.-]+$/.test(tenant) || !STATES.includes(state)) throw new Error("memory: the database claim, the tenant id or the state is not one");
  return [...MARK_TABLE, "DELETE FROM public.vera_installation", `INSERT INTO public.vera_installation (claim, tenant, state) VALUES ('${claim}', '${tenant}', '${state}')`].join("; ");
}

/** One query or command, run as the application's role; what it prints is on stdout, and several statements are one transaction. */
const sqlArgs = (sql) => client("psql", STREAM_USER, ["--no-psqlrc", "--quiet", "--tuples-only", "--no-align", "--set=ON_ERROR_STOP=1", `--command=${sql}`]);
export const markDatabaseArgs = (mark) => sqlArgs(markSql(mark));
/** Whether pgvector is there, or the role could make it: without it Hindsight cannot migrate, and a dump cannot be loaded. */
export const vectorArgs = () => sqlArgs("select exists(select 1 from pg_extension where extname = 'vector') or (select rolsuper from pg_roles where rolname = current_user)");
export const digestArgs = () => sqlArgs(DIGEST_SQL);
export const analyzeArgs = () => sqlArgs("VACUUM ANALYZE");
/** How the database is marked, null when it has no mark. */
const STANDING = "case when to_regclass('public.vera_installation') is not null then (xpath('/row/s/text()', query_to_xml('select coalesce(to_jsonb(v)->>''state'', ''serving'') as s from public.vera_installation v limit 1', false, true, '')))[1]::text end";
/** Prints how the database is marked, nothing when it has no mark. */
export const standingArgs = () => sqlArgs(`select ${STANDING}`);

/**
 * Empties the database with the application's own role, and marks it `loading` in the same transaction: everything it owns goes, `public` is made again where it owned that too, and an
 * extension an administrator made (pgvector, which the role cannot create) stays, which is why nothing here drops one by name.
 */
export const emptyDatabaseArgs = ({ claim, tenant, user = STREAM_USER }) => client("psql", user, ["--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", `--command=DROP OWNED BY CURRENT_USER; CREATE SCHEMA IF NOT EXISTS public; ${markSql({ claim, tenant, state: "loading" })}`]);

/**
 * How a dump is loaded into an emptied database, in one transaction, so a dump that does not load leaves it empty. No `--clean` and no comments: both are refused to a role that
 * does not own pgvector.
 */
const loadCommand = (database) => ["--no-owner", "--no-acl", "--no-comments", "--exit-on-error", "--single-transaction", `--dbname=${database}`];
export const loadFileArgs = (file, database, user) => client("pg_restore", user, [...loadCommand(database), `/dump/${basename(file)}`], { volumes: [`${dirname(file)}:/dump:ro`] });
/** The same from stdin, for a restore. */
export const loadStreamArgs = (database) => client("pg_restore", STREAM_USER, loadCommand(database), { flags: ["-i"] });

/**
 * What a database has to be before Hindsight uses it, and before anything in it is rewritten, as one statement that raises `vera: ...`: the role owns it; it holds no schema but
 * `public` and, in it, nothing but what this role made after the installation marked it; the mark (`vera_installation`, made here on an empty database) is this installation's, so a
 * second one is refused; an emptied `vera_installation` is claimed again, which is how an installation that lost its claim takes its database back. `alone`: no other session of the
 * role either, for the moments Hindsight is stopped. `requireMark`: the claim has to be there already, after the database's address changed, so that an empty database is not taken
 * for the one the memory is in. `states`: how the mark may stand. `readOnly`: ask, and write nothing. `claim` is a UUID and `tenant` an id (`database-stamp.mjs`).
 */
export function databaseCheckSql({ claim, tenant, alone = false, requireMark = false, states = ["serving"], readOnly = false }) {
  if (!/^[0-9a-f-]{36}$/.test(claim) || !/^[A-Za-z0-9_.-]+$/.test(tenant) || states.some((state) => !STATES.includes(state))) throw new Error("memory: the database claim, the tenant id or a state is not one");
  // What an extension made is its own (pgvector, made by an administrator).
  const notExtension = (catalog, oid) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
  const sessions = alone
    ? `
  FOR attempt IN 1..30 LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT count(*) INTO others FROM pg_stat_activity WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid();
    EXIT WHEN others = 0;
    PERFORM pg_sleep(1);
  END LOOP;
  IF others > 0 THEN
    RAISE EXCEPTION 'vera: % other session(s) of the role % are on the database with Hindsight stopped: another installation using it, or a client left open', others, current_user;
  END IF;`
    : "";
  const absent = requireMark
    ? "RAISE EXCEPTION 'vera: it carries no mark of this installation, so it is not the database the memory is in. If its address changed, to move the memory there set memory.database back, run veractl up, change it again and run veractl memory move';"
    : null;
  return `DO $vera$
DECLARE found text; marked text; standing text; others int;
BEGIN
  IF (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) <> current_user THEN
    RAISE EXCEPTION 'vera: the role % does not own the database %: give the memory a database of its own (CREATE DATABASE ... OWNER %)', current_user, current_database(), current_user;
  END IF;${sessions}
  SELECT string_agg(n.nspname, ', ') INTO found FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'public') AND ${notExtension("pg_namespace", "n.oid")};
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'vera: the database holds schemas that are not the memory''s (%): give the memory a database of its own', left(found, 200);
  END IF;
  SELECT string_agg(c.relname, ', ') INTO found FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${notExtension("pg_class", "c.oid")}
      AND (to_regclass('public.vera_installation') IS NULL OR pg_get_userbyid(c.relowner) <> current_user);
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'vera: the database holds tables that are not this installation''s memory (%): give the memory a database of its own', left(found, 200);
  END IF;
  IF to_regclass('public.vera_installation') IS NULL THEN
    ${absent ?? (readOnly ? "RETURN;" : `${MARK_TABLE[0]};`)}
  END IF;
  SELECT v.claim, coalesce(to_jsonb(v)->>'state', 'serving') INTO marked, standing FROM public.vera_installation v LIMIT 1;
  IF marked IS NULL THEN
    ${absent ?? (readOnly ? "RETURN;" : `INSERT INTO public.vera_installation (claim, tenant) VALUES ('${claim}', '${tenant}');`)}
  ELSIF marked <> '${claim}' THEN
    RAISE EXCEPTION 'vera: the database is another installation''s memory. One database and one role per installation; if that installation is gone for good, or this one is it reinstalled, run DELETE FROM vera_installation on it';
  ELSIF standing NOT IN (${states.map((state) => `'${state}'`).join(", ")}) THEN
    RAISE EXCEPTION 'vera: %', CASE standing
      WHEN 'retired' THEN 'a move left this database behind, and what it holds is older than the memory in use: to go back to it, set memory.database to where the memory is, run veractl up, then move it here with veractl memory move --replace'
      ELSE 'a move or a restore did not finish loading this database: run it again' END;
  END IF;
END $vera$;`;
}

/** The check as a detached container: the Settings service's guard admits no attach, so it is waited for and its log read. */
export const checkDatabaseArgs = ({ name, project, sql, flags = [] }) => [
  "run", "-d", "--name", name, "--label", `com.docker.compose.project=${project}`, "--network", HINDSIGHT_NETWORK.name, "--user", STREAM_USER, "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges:true", ...DATABASE_VARIABLES.flatMap((variable) => ["-e", variable]), "-e", "PGCONNECT_TIMEOUT=15",
  "--entrypoint", "psql", POSTGRES_CLIENT_IMAGE, "--no-psqlrc", "--quiet", ...flags, "--set=ON_ERROR_STOP=1", `--command=${sql}`,
];

/**
 * The doctor's look at the database, run as the check is (named, detached) because the Settings service's doctor goes through its guard: prints
 * `<server_version_num>|<pgvector's version, empty without it>|<t when this session is encrypted>|<the mark's state, empty without a mark>`.
 */
export const lookDatabaseArgs = ({ name, project }) => checkDatabaseArgs({ name, project, flags: ["--tuples-only", "--no-align"],
  sql: `select current_setting('server_version_num'), coalesce((select extversion from pg_extension where extname = 'vector'), ''), coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false), ${STANDING}` });

/**
 * Runs `databaseCheckSql` against the database `url` names and throws what it refused. Needs Hindsight's bridge (`vera-memory`) to exist.
 * @param {{ url: string, claim: string, tenant: string, project: string, alone?: boolean, requireMark?: boolean, states?: string[], readOnly?: boolean, exec: (args: string[], options?: { env: Record<string, string> }) => Promise<{ code: number, stdout: string, stderr: string }> }} args - `exec` runs `docker`
 */
export async function checkDatabase({ url, claim, tenant, project, alone = false, requireMark = false, states, readOnly = false, exec }) {
  const where = locationOf(parseDatabaseUrl(url, DATABASE_ENV));
  const name = `vera-memory-check-${randomBytes(6).toString("hex")}`;
  const said = (result) => `${result.stdout}\n${result.stderr}`.trim();
  const fail = (result) => {
    const text = said(result);
    const refusal = /vera: .*/.exec(text)?.[0];
    const error = new Error(refusal ? `memory: the database ${where} is refused: ${refusal.slice(6)}` : `memory: the database ${where} could not be checked: ${text.slice(-400)}`);
    // The database answered and said no, against one that could not be asked.
    error.refused = Boolean(refusal);
    throw error;
  };
  const started = await exec(checkDatabaseArgs({ name, project, sql: databaseCheckSql({ claim, tenant, alone, requireMark, states, readOnly }) }), { env: databaseEnv(url) });
  if (started.code !== 0) fail(started);
  try {
    const waited = await exec(["wait", name]);
    if (waited.code !== 0 || waited.stdout.trim() !== "0") fail(await exec(["logs", name]));
  } finally {
    await exec(["rm", "-f", name]);
  }
}
