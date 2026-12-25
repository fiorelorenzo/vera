#!/usr/bin/env node
// The subscription proxy's double for the payer scenarios: one loopback port that answers the management API (the fake the Settings
// service's own tests use), takes the model calls of the plans as `<account prefix>/<model>` and of the API key under `/key/`, records
// which account and model each call asked for, and hands it, stripped of the prefix, to the model double. It also stands in front of the
// Settings service, so a run can leave one of its questions unanswered. `/__double/*` is the runner's: add an account, sign one out, read
// the calls, restart the listener, mute a question of Settings.
import { createServer, request } from "node:http";
import { fileURLToPath } from "node:url";
import { startFakeProxy } from "../../../src/providers/fake-subscription-proxy.fixture.mjs";

/** The paths a model call arrives on, after the `/key` of the API key's address is taken off. */
const MODEL_PATHS = ["/v1/messages", "/v1/chat/completions", "/v1/responses"];
/** How much of a request's text is kept to tell one job's call from another's. */
const TEXT_CHARS = 6_000;

async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Everything a request's prompt says, as one string: the system text and the messages' text parts. */
function textOf(body) {
  const parts = [];
  const visit = (value) => {
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") for (const key of ["text", "content", "input"]) visit(value[key]);
  };
  visit(body.system);
  visit(body.instructions);
  visit(body.messages ?? body.input);
  return parts.join("\n").slice(-TEXT_CHARS);
}

/**
 * @param {{ port: number, managementKey: string, clientKey: string, keyApiKey: string, modelUrl: string, settings?: { port: number, url: string } }} options
 *   `clientKey` is the head's key to the proxy, `keyApiKey` the API key's own, `modelUrl` the model double. `settings` is the port the
 *   Settings service is asked on and where it really listens.
 */
export async function startProxyDouble({ port, managementKey, clientKey, keyApiKey, modelUrl, settings }) {
  const fake = await startFakeProxy({ managementKey });
  const calls = [];
  /** The path of Settings that gets no answer, or null, and how many requests for it were dropped since it was set. */
  let muted = null;
  let dropped = 0;
  const bearer = (req) => (req.headers.authorization ?? "").replace(/^Bearer /i, "") || req.headers["x-api-key"];

  function send(res, status, value) {
    const out = JSON.stringify(value);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(out) });
    res.end(out);
  }

  /** Passes a request on to `target`, streaming the answer back. */
  function forward(req, res, target, body) {
    const url = new URL(target);
    const headers = { ...req.headers, host: url.host };
    if (body !== undefined) headers["content-length"] = Buffer.byteLength(body);
    const upstream = request(url, { method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", (error) => send(res, 502, { error: String(error.message) }));
    upstream.end(body);
  }

  async function control(req, res, url) {
    const route = url.pathname.slice("/__double".length);
    if (req.method === "GET" && route === "/calls") return send(res, 200, calls);
    if (req.method === "DELETE" && route === "/calls") return send(res, 200, { removed: calls.splice(0).length });
    if (req.method === "GET" && route === "/settings/dropped") return send(res, 200, { dropped });
    const input = JSON.parse((await bodyOf(req)).toString("utf8") || "null");
    if (req.method === "POST" && route === "/accounts") return send(res, 200, { name: fake.add(input) });
    if (req.method === "POST" && route === "/settings/mute") {
      muted = input.path;
      dropped = 0;
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && route === "/accounts/status") {
      const entry = fake.credentials.get(input.name);
      if (!entry) return send(res, 404, { error: "no such account" });
      entry.status = input.status;
      entry.status_message = input.message ?? "";
      return send(res, 200, { ok: true });
    }
    // Stops listening, drops every open connection and listens again after `ms`: what a restart of the proxy looks like to the head.
    if (req.method === "POST" && route === "/restart") {
      send(res, 200, { ok: true });
      res.on("finish", () => {
        server.close(() => setTimeout(() => server.listen(port, "127.0.0.1"), input.ms));
        server.closeAllConnections();
      });
      return undefined;
    }
    return send(res, 404, { error: "unknown control" });
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname.startsWith("/__double/")) return await control(req, res, url);
      if (url.pathname.startsWith("/v8/")) return forward(req, res, `${fake.url}${req.url}`, await bodyOf(req));
      const key = url.pathname.startsWith("/key/");
      const path = key ? url.pathname.slice("/key".length) : url.pathname;
      const raw = await bodyOf(req);
      if (!MODEL_PATHS.includes(path)) return forward(req, res, `${modelUrl}${path}${url.search}`, raw.length ? raw : undefined);
      if (bearer(req) !== (key ? keyApiKey : clientKey)) return send(res, 401, { error: { message: "the key of this request is not the one this address takes" } });
      const body = JSON.parse(raw.toString("utf8"));
      const slash = key ? -1 : body.model.indexOf("/");
      const account = key ? "key" : slash < 0 ? null : body.model.slice(0, slash);
      const model = slash < 0 ? body.model : body.model.slice(slash + 1);
      const call = { at: new Date().toISOString(), account, model, path, text: textOf(body), status: null };
      calls.push(call);
      res.on("finish", () => (call.status = res.statusCode));
      return forward(req, res, `${modelUrl}${path}${url.search}`, JSON.stringify({ ...body, model }));
    } catch (error) {
      return send(res, 500, { error: String(error.message) });
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const front = settings
    ? createServer(async (req, res) => {
        if (new URL(req.url, "http://localhost").pathname === muted) {
          dropped += 1;
          return req.socket.destroy();
        }
        const body = await bodyOf(req);
        return forward(req, res, `${settings.url}${req.url}`, body.length ? body : undefined);
      })
    : null;
  if (front) await new Promise((resolve) => front.listen(settings.port, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    calls,
    add: fake.add,
    close: async () => {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      if (front) {
        front.closeAllConnections();
        front.close();
      }
      await fake.close();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = (name) => {
    if (!process.env[name]) throw new Error(`${name} is not set`);
    return process.env[name];
  };
  const settings = { port: Number(env("SETTINGS_FRONT_PORT")), url: env("SETTINGS_URL") };
  await startProxyDouble({ port: Number(env("PROXY_PORT")), managementKey: env("MANAGEMENT_KEY"), clientKey: env("CLIENT_KEY"), keyApiKey: env("KEY_API_KEY"), modelUrl: env("MODEL_URL"), settings });
  console.log(`proxy double on 127.0.0.1:${process.env.PROXY_PORT}`);
}
