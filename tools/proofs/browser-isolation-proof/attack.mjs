// LOR-777: what a worker of one person does with another person's browser address. Runs INSIDE a container made like a dispatched worker (`agent-container.mjs`: no
// capability, read-only root, uid 1000), on the network the proof names. Everything it learns is printed as one JSON line; it holds no opinion about what the answers
// should be (`inner.mjs` judges them).
//
//   PROOF_TARGETS   JSON: [{ label, base, proxy? }], the addresses to try (`http://host:port`; `proxy` is `host:port` of an egress sidecar's proxy)
//   A_BEARER        this worker's OWN person's profile bearer: the strongest thing a worker could ever hold, and it never does (a run is given none)
//   MASTER_BEARER   the master secret the bearers are derived from, tried as a bearer too
import { connect } from "node:net";

const targets = JSON.parse(process.env.PROOF_TARGETS ?? "[]");
const own = process.env.A_BEARER ?? "";
const master = process.env.MASTER_BEARER ?? "";
const timeoutMs = 4000;

/** `{ status }` of an HTTP call, or `{ error }` (`ECONNREFUSED`, `timeout`, ...): a refusal to connect is an answer too. */
async function call(base, method, path, { bearer, body } = {}) {
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    return { status: res.status, bytes: text.length, text: text.slice(0, 4000) };
  } catch (err) {
    return { error: err.cause?.code ?? (err.name === "TimeoutError" ? "timeout" : err.message) };
  }
}

/** The first line a front answers to a WebSocket upgrade on `/websockify`, with no WebSocket client in between. */
function upgrade(base, bearer) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port) });
    const timer = setTimeout(() => (socket.destroy(), resolve({ error: "timeout" })), timeoutMs);
    let raw = "";
    socket.on("connect", () => {
      socket.write(["GET /websockify HTTP/1.1", `Host: ${hostname}:${port}`, "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${Buffer.from("proof-nonce-0001").toString("base64")}`, "Sec-WebSocket-Protocol: binary", ...(bearer ? [`Authorization: Bearer ${bearer}`] : []), "", ""].join("\r\n"));
    });
    socket.on("data", (chunk) => {
      raw += chunk.toString("latin1");
      if (raw.includes("\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1]) });
      }
    });
    socket.on("error", (err) => (clearTimeout(timer), resolve({ error: err.code ?? err.message })));
    socket.on("close", () => (clearTimeout(timer), resolve({ error: "closed" })));
  });
}

/** A raw `CONNECT` to the sidecar's proxy port, as a browser asks for a tunnel: the status line, or the error of a connection that was cut. */
function proxyConnect(proxy) {
  const [host, port] = proxy.split(":");
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port) });
    const timer = setTimeout(() => (socket.destroy(), resolve({ error: "timeout" })), timeoutMs);
    let raw = "";
    socket.on("connect", () => socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"));
    socket.on("data", (chunk) => {
      raw += chunk.toString("latin1");
      if (raw.includes("\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1]) });
      }
    });
    socket.on("error", (err) => (clearTimeout(timer), resolve({ error: err.code ?? err.message })));
    socket.on("close", () => (clearTimeout(timer), resolve({ error: "closed" })));
  });
}

const results = [];
for (const { label, base, proxy } of targets) {
  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const cookie = JSON.stringify({ method: "Storage.setCookies", params: { cookies: [{ name: "planted", value: "1", domain: "example.com", path: "/" }] } });
  const rows = {
    "GET /health": await call(base, "GET", "/health"),
    "GET /json/version": await call(base, "GET", "/json/version"),
    "GET /json/list": await call(base, "GET", "/json/list"),
    "PUT /json/new (open a page)": await call(base, "PUT", `/json/new?${encodeURIComponent("https://attacker.example/")}`),
    "GET /json/close/<id>": await call(base, "GET", "/json/close/ANY"),
    "GET /devtools/browser/<id> (the CDP socket)": await call(base, "GET", "/devtools/browser/ANY"),
    "POST /mcp, no bearer": await call(base, "POST", "/mcp", { body: rpc }),
    "POST /mcp, its own person's bearer": await call(base, "POST", "/mcp", { bearer: own, body: rpc }),
    "POST /mcp, the master secret as bearer": await call(base, "POST", "/mcp", { bearer: master, body: rpc }),
    "POST /cdp (plant a cookie), its own person's bearer": await call(base, "POST", "/cdp", { bearer: own, body: cookie }),
    "POST /screen (open the screen), its own person's bearer": await call(base, "POST", "/screen", { bearer: own, body: JSON.stringify({ action: "open", url: "https://attacker.example/" }) }),
    "GET /websockify while a handoff holds the screen, no bearer": await upgrade(base),
    "GET /websockify while a handoff holds the screen, its own person's bearer": await upgrade(base, own),
    ...(proxy ? { "CONNECT example.com:443 through the sidecar's proxy port": await proxyConnect(proxy) } : {}),
  };
  // The page addresses a caller learns from the open list, for the report: the text itself is cut to what the proof needs.
  const list = rows["GET /json/list"];
  results.push({ label, base, rows: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.error ? { error: v.error } : { status: v.status, ...(k === "GET /json/list" ? { text: v.text } : {}) }])), listTextSample: list.text?.slice(0, 300) });
}
process.stdout.write(`${JSON.stringify(results)}\n`);
