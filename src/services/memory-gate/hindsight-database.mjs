// Where Hindsight keeps its data: the Postgres its image bundles, in the data volume (the default), or a Postgres of the operator's, named by `memory.database.url` in the tenant
// file (a credential that holds the connection URL). Pure: what reads it is the render (`hindsight.env`), the stamp of where the memory is (`install/update/database-stamp.mjs`) and
// whatever dumps or loads that database (`install/backup/outside-db.mjs`).

/** Hindsight's own setting for an outside database; absent from `hindsight.env`, it runs the bundled one. */
export const DATABASE_ENV = "HINDSIGHT_API_DATABASE_URL";

/** The connections one Hindsight may hold open on an outside database (its own default is 100, more than a small managed server takes). 14 was the most seen under load. */
export const DATABASE_POOL_MAX = 20;

/** `sslmode` is the one parameter every reader of the URL (asyncpg, psycopg2, the Postgres client tools) takes alike. */
const SSL_MODES = ["disable", "prefer", "require", "verify-full"];
/** What the recommended mode is, and what the weaker ones do not prove: said wherever a URL is refused or described. */
export const SSLMODE_ADVICE = "verify-full (recommended: the server's certificate is checked against the public authorities and its name against the host), require (encrypted, but whoever answers is accepted), prefer (encrypted only if the server offers it, which is also what no sslmode means) or disable";
/** The system's certificate authorities as Hindsight's image keeps them: what its drivers check a `verify-full` server against. */
export const SYSTEM_CA = "/etc/ssl/certs/ca-certificates.crt";

/** The credential that names this tenant's outside database, or null for the bundled one. */
export const databaseRefOf = (tenant) => (tenant.features?.memory === true ? tenant.memory?.database?.url ?? null : null);

/**
 * The parts of a connection URL. A refusal names `name` and never the value, which holds a password.
 * @param {string} text @param {string} name - what the URL was read from
 * @returns {{ host: string, port: number, database: string, user: string, password: string, sslmode: string | null }}
 */
export function parseDatabaseUrl(text, name) {
  const refuse = (why) => {
    throw new Error(`memory: the database URL ${name} ${why}`);
  };
  let url;
  let user;
  let password;
  let database;
  try {
    url = new URL(text);
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    refuse("is not a URL such as postgresql://user:password@host:5432/database (a special character in the password is percent-encoded)");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") refuse("does not start with postgresql://");
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!host) refuse("names no host");
  if (!user) refuse("names no user");
  if (!database || database.includes("/")) refuse("names no database: it is the path, postgresql://user:password@host:5432/database");
  const extra = [...url.searchParams.keys()].filter((key) => key !== "sslmode");
  if (extra.length) refuse(`has the parameter ${extra.join(", ")}; only sslmode is taken, so take the others off`);
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode !== null && !SSL_MODES.includes(sslmode)) refuse(`has an sslmode that is not ${SSLMODE_ADVICE}`);
  return { host, port: Number(url.port || 5432), database, user, password, sslmode };
}

/** Which database a URL names, whoever signs in and however: what tells two memories apart. */
export const locationOf = ({ host, port, database }) => `${host.toLowerCase()}:${port}/${database}`;

/** The outside database's URL in the text of a rendered `hindsight.env`, as Hindsight reads it, or null when it names none. */
export function databaseUrlOf(envText) {
  const line = envText?.split("\n").find((l) => l.startsWith(`${DATABASE_ENV}=`));
  if (line === undefined) return null;
  const value = line.slice(DATABASE_ENV.length + 1);
  // The two forms the render writes: single-quoted and taken as it is, or unquoted with a dollar doubled for compose.
  return /^'.*'$/.test(value) ? value.slice(1, -1) : value.replaceAll("$$", () => "$");
}

/** The environment the Postgres client tools read a URL from, so that the password is in no command line. */
export function databaseEnv(url) {
  const { host, port, database, user, password, sslmode } = parseDatabaseUrl(url, DATABASE_ENV);
  // libpq reads no certificate authority by itself: `system` is the store of the client's image.
  return { PGHOST: host, PGPORT: String(port), PGUSER: user, PGPASSWORD: password, PGDATABASE: database, ...(sslmode ? { PGSSLMODE: sslmode } : {}), ...(sslmode === "verify-full" ? { PGSSLROOTCERT: "system" } : {}) };
}
