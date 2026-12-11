// LOR-834: starts the database server (`@bytebase/dbhub`) of a PostgreSQL connector from the head's image: `node /app/mcp/postgres-launch.mjs [--read-only]`, with the connection in the
// environment variable `POSTGRES_CONNECTION` (`postgres-connection.mjs`: a credential of the tenant, base64 of a JSON document).
//
// It writes the TOML dbhub needs (and, for an SSH tunnel, the private key) into a directory only this process can read, runs dbhub over stdio on it, and removes the directory when dbhub ends or is
// stopped. dbhub itself does not get the connection in its environment. A connection that cannot be read stops here with a sentence that names the field and never holds a value.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CONNECTION_ENV, DBHUB, READ_ONLY_FLAG, decodeConnection, renderConfig } from "./postgres-connection.mjs";

/**
 * Writes what dbhub needs and returns how to run it and what to remove.
 * @param {{ env: NodeJS.ProcessEnv, argv: string[], base?: string }} input
 * @returns {{ dir: string, args: string[] } | { problem: string }}
 */
export function prepare({ env, argv, base = tmpdir() }) {
  const unknown = argv.filter((arg) => arg !== READ_ONLY_FLAG);
  if (unknown.length > 0) return { problem: `unknown argument ${JSON.stringify(unknown[0])}; the only one is ${READ_ONLY_FLAG}` };
  if (typeof env[CONNECTION_ENV] !== "string" || env[CONNECTION_ENV] === "") return { problem: `${CONNECTION_ENV} is not set: the connector has no connection saved` };
  const decoded = decodeConnection(env[CONNECTION_ENV]);
  if (decoded.problem) return { problem: `${CONNECTION_ENV} is not a connection: ${decoded.problem}` };
  const dir = mkdtempSync(join(base, "postgres-"));
  try {
    let keyFile;
    if (decoded.connection.ssh) {
      keyFile = join(dir, "ssh_key");
      writeFileSync(keyFile, decoded.connection.ssh.key, { mode: 0o600 });
    }
    const config = join(dir, "dbhub.toml");
    writeFileSync(config, renderConfig(decoded.connection, { readOnly: argv.includes(READ_ONLY_FLAG), keyFile }), { mode: 0o600 });
    return { dir, args: ["--transport", "stdio", `--config=${config}`] };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    return { problem: `the configuration could not be written (${err.code ?? "error"})` };
  }
}

/**
 * Runs dbhub on the prepared files and resolves with the exit code the launcher itself ends with.
 * @param {{ env?: NodeJS.ProcessEnv, argv?: string[], dbhub?: string, base?: string, stderr?: { write: (text: string) => unknown } }} [options] `dbhub` stands in for the server in a test.
 */
export function launch({ env = process.env, argv = process.argv.slice(2), dbhub = DBHUB, base, stderr = process.stderr } = {}) {
  const prepared = prepare({ env, argv, base });
  if (prepared.problem) {
    stderr.write(`postgres-launch: ${prepared.problem}\n`);
    return Promise.resolve(2);
  }
  // dbhub gets everything the head's process had but the connection: the file is what it reads.
  const { [CONNECTION_ENV]: _held, ...rest } = env;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [dbhub, ...prepared.args], { stdio: "inherit", env: rest });
    const forward = (signal) => () => child.kill(signal);
    const handlers = ["SIGTERM", "SIGINT", "SIGHUP"].map((signal) => [signal, forward(signal)]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      for (const [signal, handler] of handlers) process.off(signal, handler);
      rmSync(prepared.dir, { recursive: true, force: true });
      resolve(code);
    };
    child.on("error", (err) => {
      stderr.write(`postgres-launch: the database server could not be started (${err.code ?? "error"})\n`);
      finish(1);
    });
    child.on("exit", (code, signal) => finish(code ?? (signal === "SIGTERM" ? 143 : 1)));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await launch();
}
