// LOR-834: the shape of a database connector's server (the catalog's `postgres` entry, `auth.kind: "database"`), the one thing the other catalog entries have no counterpart for: it is not
// a vendor's address but a process of the head's own image, started over stdio (`deploy/overlay/mcp/postgres-launch.mjs`, docs/servers/database.md), and its connection is one credential.
//
//   transport  { kind: stdio, command: node, args: [<launcher>] or [<launcher>, --read-only], env: { POSTGRES_CONNECTION: <the credential's name> } }
//   auth       { kind: none }: nobody signs in; the connection is the credential
//
// Whether a tool of it asks is the server's `readTools`, written next to this transport and read back by `readOnlyOf`: `execute_sql` is a read tool only when the launcher is told `--read-only`.
import { CONNECTION_ENV, LAUNCHER, READ_ONLY_FLAG } from "../../../../deploy/overlay/mcp/postgres-connection.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** What the catalog states of how a database entry is started; the wizard of the head builds the server from it. */
export const POSTGRES_LAUNCH = Object.freeze({ command: "node", script: LAUNCHER, readOnlyFlag: READ_ONLY_FLAG, env: CONNECTION_ENV });

/** The stdio transport of a database connector whose connection is the credential `ref`. */
export function databaseTransport({ ref, readOnly }) {
  return { kind: "stdio", command: POSTGRES_LAUNCH.command, args: [POSTGRES_LAUNCH.script, ...(readOnly ? [POSTGRES_LAUNCH.readOnlyFlag] : [])], env: { [POSTGRES_LAUNCH.env]: ref } };
}

/**
 * Whether `server`'s transport is exactly the one `databaseTransport` makes, and then what it says: the credential it names and whether the launcher is told `--read-only`. Null for any other
 * transport (a hand-written command, an HTTP address, a launcher with another argument, an environment with another variable).
 * @returns {{ ref: string, readOnly: boolean } | null}
 */
export function databaseShape(server) {
  const transport = server?.transport;
  if (!isObject(transport) || transport.kind !== "stdio" || transport.command !== POSTGRES_LAUNCH.command || !Array.isArray(transport.args)) return null;
  if (Object.keys(transport).some((key) => !["kind", "command", "args", "env"].includes(key))) return null;
  const [script, ...rest] = transport.args;
  if (script !== POSTGRES_LAUNCH.script || rest.length > 1 || (rest.length === 1 && rest[0] !== POSTGRES_LAUNCH.readOnlyFlag)) return null;
  const env = transport.env;
  if (!isObject(env) || Object.keys(env).length !== 1 || typeof env[POSTGRES_LAUNCH.env] !== "string" || env[POSTGRES_LAUNCH.env] === "") return null;
  return { ref: env[POSTGRES_LAUNCH.env], readOnly: rest.length === 1 };
}

/** Whether `server` runs the database launcher of the image, whoever wrote the rest of it. Used where the server is judged without the catalog (is it the installation's own, is it a connector a person manages). */
export const isDatabaseServer = (server) => databaseShape(server) !== null;
