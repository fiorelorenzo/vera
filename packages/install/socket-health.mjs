// LOR-816: the healthcheck of a service that listens on a Unix socket, or forwards to one: `node socket-health.mjs <socket path>...` exits 0 when every socket accepts a connection
// within a few seconds, and 1, naming the first that does not, when one is missing or nobody listens on it. A service that is running with no socket is not serving what it is for,
// and `doctor` and the installation's own check read the container's health.
import { connect } from "node:net";

const TIMEOUT_MS = 3000;

/** Resolves with null when `path` accepts a connection, else with why not. */
export function socketProblem(path, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (why) => {
      socket.destroy();
      resolve(why);
    };
    socket.setTimeout(timeoutMs, () => done("it did not answer"));
    socket.once("connect", () => done(null));
    socket.once("error", (err) => done(err.code === "ENOENT" ? "no such socket" : err.code === "ECONNREFUSED" ? "nothing listens on it" : err.message));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const paths = process.argv.slice(2);
  if (paths.length === 0) {
    process.stderr.write("usage: socket-health.mjs <socket path>...\n");
    process.exit(2);
  }
  for (const path of paths) {
    const why = await socketProblem(path);
    if (why) {
      process.stderr.write(`${path}: ${why}\n`);
      process.exit(1);
    }
  }
  process.exit(0);
}
