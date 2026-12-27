// A fake of what a desktop asks of the Docker daemon, over a socket, running nothing: the calls of the Engine API the adapter makes, and for each started container a fake front
// listening on a Unix socket in the directory the create body binds at /run/desktop, as the image's own does. `hostRoot` of the tests is the root itself, so a bind's source is the
// directory this process sees.
import { chmodSync, closeSync, openSync } from "node:fs";
import { createServer } from "node:http";
import { DESKTOP_RUN, DESKTOP_DOCUMENTS } from "./desktop-shape.mjs";

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
};

/** The front's default: the health the service waits for, then an echo behind the bearer of this desktop. */
function front(req, res, container) {
  if (req.url === "/health") return json(res, container.ready ? 200 : 503, { ok: container.ready });
  if (req.headers.authorization !== `Bearer ${container.token}`) return json(res, 401, { error: "unauthorized" });
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => json(res, 200, { desktop: container.name, method: req.method, path: req.url, body: Buffer.concat(chunks).toString("utf8") }));
}

export function fakeEngine() {
  /** name -> container */
  const containers = new Map();
  const engine = {
    containers,
    /** How the fronts of containers started from now on answer. */
    behaviour: front,
    front,
    /** Whether a started front says it is ready. */
    ready: true,
    /** A container started from now on ends at once, saying this. */
    exitsWith: null,
    refusesRemove: false,
    async exit(name, said = "desktop: the document was closed") {
      const container = containers.get(name);
      container.running = false;
      container.said = said;
      await container.close();
    },
  };

  async function start(container) {
    container.running = true;
    if (engine.exitsWith !== null) return engine.exit(container.name, engine.exitsWith);
    // Bound through a descriptor of its directory: the whole path is longer than a Unix socket's may be.
    const fd = openSync(container.sock, "r");
    const server = createServer((req, res) => container.behaviour(req, res, container));
    await new Promise((resolve) => server.listen(`/proc/self/fd/${fd}/front.sock`, resolve));
    chmodSync(`/proc/self/fd/${fd}/front.sock`, 0o666);
    container.close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(closeSync(fd)));
        container.close = async () => {};
      });
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { pathname, searchParams } = new URL(req.url, "http://daemon");
    if (pathname === "/containers/json") {
      const { label = [] } = JSON.parse(searchParams.get("filters") ?? "{}");
      const wanted = label.map((entry) => entry.split(/=(.*)/s, 2));
      return json(res, 200, [...containers.values()].filter((c) => wanted.every(([key, value]) => c.body.Labels[key] === value)).map((c) => ({ Id: c.name, Labels: c.body.Labels })));
    }
    if (pathname === "/containers/create") {
      const name = searchParams.get("name");
      const body = JSON.parse(Buffer.concat(chunks));
      const bind = (to) => body.HostConfig.Binds.map((entry) => entry.split(":")).find(([, at]) => at === to)?.[0];
      containers.set(name, {
        name, body, running: false, said: "",
        token: body.Env.find((entry) => entry.startsWith("DESKTOP_TOKEN="))?.slice("DESKTOP_TOKEN=".length),
        sock: bind(DESKTOP_RUN), documents: bind(DESKTOP_DOCUMENTS),
        ready: engine.ready, behaviour: engine.behaviour, close: async () => {},
      });
      return json(res, 201, { Id: name });
    }
    const [, ref, verb] = pathname.match(/^\/containers\/([^/]+)(?:\/(\w+))?$/) ?? [];
    const container = containers.get(decodeURIComponent(ref ?? ""));
    if (!container) return json(res, 404, { message: "No such container" });
    if (req.method === "DELETE") {
      if (engine.refusesRemove) return json(res, 500, { message: "device or resource busy" });
      await container.close();
      containers.delete(container.name);
      return json(res, 204);
    }
    if (verb === "start") {
      await start(container);
      return json(res, 204);
    }
    if (verb === "json") return json(res, 200, { Name: `/${container.name}`, State: { Running: container.running }, Config: { Labels: container.body.Labels } });
    const said = Buffer.from(`${container.said}\n`);
    const header = Buffer.alloc(8);
    header[0] = 2;
    header.writeUInt32BE(said.length, 4);
    res.writeHead(200);
    res.end(Buffer.concat([header, said]));
  });

  engine.listen = (socket) => new Promise((resolve) => server.listen(socket, resolve));
  engine.close = async () => {
    for (const container of containers.values()) await container.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return engine;
}
