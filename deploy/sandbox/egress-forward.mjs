// Inside a sandbox run: 127.0.0.1:<port> piped to a Unix socket of the person's directory (`src/services/sandbox-egress`), which the run was given read-only: the egress proxy's, and, for a run that holds a
// lease token, the lease socket's (`vera-lease` speaks to it).
//   node egress-forward.mjs <socket path> [port]
// The container has no network interface of its own, so this loopback listener and the socket behind it are the only way out; `sandbox-entry` starts them and sets the proxy variables.
// Nothing is inspected or added. A socket that is gone or has nobody listening closes the connection at once, which a client reads as a refusal.
import { createServer, connect } from "node:net";

const [socketPath, port = "3128"] = process.argv.slice(2);
if (!socketPath) {
  console.error("usage: egress-forward.mjs <socket path> [port]");
  process.exit(2);
}

createServer({ allowHalfOpen: true }, (client) => {
  const upstream = connect({ path: socketPath, allowHalfOpen: true });
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
}).listen(Number(port), "127.0.0.1");
