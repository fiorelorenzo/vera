// A fake of what a desktop asks of the Docker daemon, over a socket, running nothing: the calls of the Engine API the adapter makes, and for each started container the image's own `dial`
// connecting to the socket in the directory the create body binds at /run/desktop, with a fake front behind it. `hostRoot` of the tests is the root itself, so a bind's source is the
// directory this process sees.
import { closeSync, openSync } from "node:fs";
import { createServer } from "node:http";
import { dial } from "../../../deploy/desktop-container/front.mjs";
import { DESKTOP_RUN, DESKTOP_SOCKET } from "./desktop-shape.mjs";

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** The front's default: health as the image says it, one document in and back, then an echo behind the bearer of this desktop. */
function front(req, res, container) {
  const url = new URL(req.url, "http://front");
  if (url.pathname === "/health") {
    const ready = container.document !== null && container.ready;
    return json(res, ready ? 200 : 503, { ok: ready, ...(container.document === null ? { waiting: true } : {}) });
  }
  if (req.headers.authorization !== `Bearer ${container.token}`) return json(res, 401, { error: "unauthorized" });
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (url.pathname === "/documents") return json(res, 200, { files: [...container.files].map(([name, { bytes, modified }]) => ({ name, size: bytes.length, modified })), ended: container.ended });
    if (url.pathname !== "/document") return json(res, 200, { desktop: container.name, method: req.method, path: req.url, body: body.toString("utf8") });
    if (req.method === "PUT") {
      container.document = { name: url.searchParams.get("name"), app: url.searchParams.get("app"), bytes: body };
      if (container.document.name !== null) container.save(container.document.name, body);
      return json(res, 200, { ok: true });
    }
    const file = container.files.get(url.searchParams.get("name"));
    if (!file) return json(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(file.bytes);
  });
}

export function fakeEngine() {
  let saves = 0;
  /** name -> container */
  const containers = new Map();
  const engine = {
    containers,
    /** How the fronts of containers created from now on answer. */
    behaviour: front,
    front,
    /** Whether a started front that has its document says it is ready. */
    ready: true,
    /** A container started from now on ends at once, saying this. */
    exitsWith: null,
    refusesRemove: false,
    async exit(name, said = "desktop: the document was closed") {
      const container = containers.get(name);
      container.running = false;
      container.said = said;
      container.close();
    },
  };

  function start(container) {
    container.running = true;
    if (engine.exitsWith !== null) return engine.exit(container.name, engine.exitsWith);
    // Reached through a descriptor of its directory: the whole path is longer than a Unix socket's may be.
    const fd = openSync(container.run, "r");
    const stop = dial(createServer((req, res) => container.behaviour(req, res, container)), `/proc/self/fd/${fd}/${DESKTOP_SOCKET}`, { retryMs: 10 });
    container.close = () => {
      stop();
      closeSync(fd);
      container.close = () => {};
    };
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
      containers.set(name, {
        name, body, running: false, said: "", document: null, ended: false,
        /** The files of its document directory, by name, as the app in it would save them. */
        files: new Map(),
        save(file, bytes) {
          this.files.set(file, { bytes: Buffer.from(bytes), modified: (saves += 1) });
        },
        token: body.Env.find((entry) => entry.startsWith("DESKTOP_TOKEN="))?.slice("DESKTOP_TOKEN=".length),
        run: body.HostConfig.Binds.map((entry) => entry.split(":")).find(([, at]) => at === DESKTOP_RUN)?.[0],
        ready: engine.ready, behaviour: engine.behaviour, close: () => {},
      });
      return json(res, 201, { Id: name });
    }
    const [, ref, verb] = pathname.match(/^\/containers\/([^/]+)(?:\/(\w+))?$/) ?? [];
    const container = containers.get(decodeURIComponent(ref ?? ""));
    if (!container) return json(res, 404, { message: "No such container" });
    if (req.method === "DELETE") {
      if (engine.refusesRemove) return json(res, 500, { message: "device or resource busy" });
      container.close();
      containers.delete(container.name);
      return res.writeHead(204).end();
    }
    if (verb === "start") {
      await start(container);
      return res.writeHead(204).end();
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
    for (const container of containers.values()) container.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return engine;
}
