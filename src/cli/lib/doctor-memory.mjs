// The row `veractl doctor` adds for an outside memory database (`memory.database.url`): that it answers, that its server and pgvector are ones the release works with, and whether the
// connection is encrypted. No row for the bundled database, which Hindsight's own healthcheck covers, as it does this one's reach for the installation's own check.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { CLIENT_MAJOR, lookDatabaseArgs } from "../../install/backup/outside-db.mjs";
import { DATABASE_ENV, databaseEnv, databaseUrlOf, locationOf, parseDatabaseUrl } from "../../services/memory-gate/hindsight-database.mjs";
import { memoryUnsettled, unsettledWhy } from "../../install/update/database-stamp.mjs";

const OLDEST_MAJOR = 17;
/** The pgvector the pinned Hindsight runs on in the bundled database (0.8.5). */
const OLDEST_VECTOR = [0, 8];

const older = (version, floor) => {
  const [major, minor = 0] = version.split(".").map(Number);
  return major < floor[0] || (major === floor[0] && minor < floor[1]);
};

/** Starts the look, waits for it and reads its log: the Settings guard admits no attached run. */
function look(exec, project, env) {
  const container = `vera-memory-check-${randomBytes(6).toString("hex")}`;
  const started = exec("docker", lookDatabaseArgs({ name: container, project }), { env });
  if (started.code !== 0) return started;
  try {
    const waited = exec("docker", ["wait", container]);
    const logs = exec("docker", ["logs", container]);
    return { code: waited.code === 0 && waited.stdout.trim() === "0" ? logs.code : 1, stdout: logs.stdout, stderr: logs.stderr };
  } finally {
    exec("docker", ["rm", "-f", container]);
  }
}

/** What the connection proves, for the row: `verify-full` is the only mode that says who answered. */
function encryption(sslmode, encrypted) {
  if (!encrypted) return `not encrypted (sslmode=${sslmode ?? "prefer"}): only for a private network`;
  return sslmode === "verify-full" ? "TLS, the server's certificate checked" : `TLS, the server's certificate not checked (sslmode=${sslmode ?? "prefer"}; verify-full checks it)`;
}

/**
 * @param {{ stateDir: string, exec: (command: string, args: string[], options?: { env?: Record<string, string> }) => { code: number, stdout: string, stderr: string } }} args
 * @returns {{ name: string, status: "pass" | "fail", reason: string } | null}
 */
export function checkMemoryDatabase({ stateDir, project = "vera", exec }) {
  const file = join(stateDir, "hindsight.env");
  const url = databaseUrlOf(existsSync(file) ? readFileSync(file, "utf8") : null);
  const name = "memory-database";
  // A move or a restore that did not finish, bundled or outside: nothing serves the memory until it has.
  const unsettled = memoryUnsettled(stateDir);
  if (unsettled) return { name, status: "fail", reason: unsettledWhy(unsettled) };
  if (!url) return null;
  const parsed = parseDatabaseUrl(url, DATABASE_ENV);
  const where = locationOf(parsed);
  const fail = (reason) => ({ name, status: "fail", reason: `${where}: ${reason}` });
  const asked = look(exec, project, databaseEnv(url));
  const answer = /^(\d+)\|([\d.]*)\|(t|f|true|false)\|([a-z]*)$/m.exec(asked.stdout.trim());
  if (asked.code !== 0 || !answer) return fail(`does not answer: ${(asked.stderr || asked.stdout).trim().split("\n").slice(-2).join(" ")}`);
  const [, number, vector, ssl, standing] = answer;
  const major = Math.floor(Number(number) / 10_000);
  const server = `PostgreSQL ${major}.${Number(number) % 10_000}`;
  if (major < OLDEST_MAJOR || major > CLIENT_MAJOR) return fail(`${server}: the memory runs on ${OLDEST_MAJOR} or ${CLIENT_MAJOR}, which is what a copy of it can be taken from and loaded into`);
  if (!vector) return fail("has no pgvector: an administrator runs CREATE EXTENSION vector on it once");
  if (older(vector, OLDEST_VECTOR)) return fail(`pgvector ${vector} is older than ${OLDEST_VECTOR.join(".")}: update the extension`);
  if (standing === "retired") return fail("a move left this database behind and it is older than the memory in use: nothing serves it until the memory is moved back onto it");
  if (standing === "loading") return fail("a move or a restore did not finish loading it: run it again");
  return { name, status: "pass", reason: `${where}: ${server}, pgvector ${vector}, ${encryption(parsed.sslmode, ssl.startsWith("t"))}` };
}
