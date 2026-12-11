// LOR-768: the command of the `hindsight-loopback` container. `FORWARD=<listen port>=<host>:<port>,...`: each connection to a listen port is piped to its target, both ways, and closed
// when either side is. Nothing is inspected and nothing is added: it exists so that docker can publish a bridge container's ports on the host's loopback.
import { createServer, connect } from "node:net";

/** @param {string} text e.g. `8888=172.30.6.10:8888,9999=172.30.6.10:9999` */
export function parseForwards(text) {
  return text.split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const m = /^(\d{1,5})=([0-9.]+):(\d{1,5})$/.exec(entry);
    if (!m) throw new Error(`tcp-forward: "${entry}" is not <port>=<ipv4>:<port>`);
    return { listen: Number(m[1]), host: m[2], port: Number(m[3]) };
  });
}

export function createForward({ host, port }) {
  return createServer((client) => {
    const upstream = connect({ host, port });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const forwards = parseForwards(process.env.FORWARD ?? "");
  if (!forwards.length) {
    console.error("tcp-forward: FORWARD is empty");
    process.exit(2);
  }
  for (const f of forwards) createForward(f).listen(f.listen, "0.0.0.0", () => console.log(`forward :${f.listen} -> ${f.host}:${f.port}`));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}
