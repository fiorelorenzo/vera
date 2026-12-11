// LOR-816: the command of the `hindsight-relay` container. `FORWARD=<port>=<socket path>,...` and `FORWARD_HOST` (default 0.0.0.0): each connection to a port is piped to
// the Unix socket, both ways. It exists so that Hindsight, which is a third party's image on a bridge of its own, reaches a service of the host (the memory gate's model
// relay) through a file in a directory this container is given, and not through a packet to the host's address a firewall may drop (`packages/core/socket-forward.mjs`).
import { listenForwards, parseSocketForwards } from "@assistant/core/socket-forward.mjs";

if (import.meta.url === `file://${process.argv[1]}`) {
  let forwards;
  try {
    forwards = parseSocketForwards(process.env.FORWARD);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (!forwards.length) {
    console.error("socket-forward: FORWARD is empty");
    process.exit(2);
  }
  const host = process.env.FORWARD_HOST || "0.0.0.0";
  // A socket that is not there is said once per minute, not once per connection: Hindsight retries.
  let said = 0;
  const onError = (err) => {
    if (Date.now() - said < 60_000) return;
    said = Date.now();
    console.error(`socket-forward: ${err.message}`);
  };
  try {
    await listenForwards(forwards, { host, onError });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  for (const { port, socketPath } of forwards) console.log(`forward ${host}:${port} -> ${socketPath}`);
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}
