// A stand-in for the subscription proxy's management API (CLIProxyAPI v8, `subscription-proxy.mjs`'s client) for the tests of the Accounts
// API and the budget guard: an in-process loopback server that answers the shapes the real container was measured to answer, with no
// network and no token anywhere. Not a test file itself.
//
// What it models (and the real proxy does, measured 2026-10-23): the management key as a bearer; `GET /credentials` listing accounts
// with `note` echoed and `prefix` not; `PATCH /credentials/fields` setting `prefix` and `note` of one account; a sign-in as `auth-url`
// (a state and an address), `callback` (the pasted address; its `code` names the upstream account as `<code>@example.com`) and `status`
// (`wait` until the callback, then `ok`); a sign-in of an upstream account that is already listed overwrites its file, which loses its
// `prefix` and `note`; and `requests/api-call` answering the provider's usage body for an account, with `$TOKEN$` left for the proxy.
import { createServer } from "node:http";

const OWN = (name) => name.replace(/[^A-Za-z0-9@._-]/g, "_");

/**
 * @param {{ managementKey?: string, now?: () => number }} [options]
 * @returns {Promise<{ port: number, url: string, close: () => Promise<void>, requests: Array<{ method: string, path: string, body: any }>, credentials: Map<string, object>, prefixes: Map<string, string>, usage: Map<string, object|Error>, sessions: Map<string, object>, add: (entry: object) => string, failNextSignIn: (message: string) => void }>}
 */
export async function startFakeProxy({ managementKey = "m".repeat(40), now = () => Date.now() } = {}) {
  const credentials = new Map();
  const prefixes = new Map();
  const usage = new Map();
  const sessions = new Map();
  const requests = [];
  let counter = 0;
  let failNext = null;
  const stamp = () => new Date(now() + (counter += 1)).toISOString();

  const listed = (entry) => ({ id: entry.name, name: entry.name, auth_index: entry.auth_index, provider: entry.provider, email: entry.email, label: entry.label ?? entry.email, status: entry.status ?? "active", status_message: entry.status_message ?? "", disabled: entry.disabled ?? false, note: entry.note ?? "", ...(entry.last_refresh ? { last_refresh: entry.last_refresh } : {}), created_at: entry.created_at, modtime: entry.modtime, ...(entry.provider === "codex" ? { id_token: { chatgpt_account_id: entry.chatgpt_account_id ?? `acct-${entry.auth_index}`, plan_type: "plus" } } : {}) });

  /** Adds an account as if it had been signed in outside (an administrator's, or one that was there before): `{ provider, email, note?, prefix? }`. Returns its name. */
  function add({ provider, email, note = "", prefix = "", name, status }) {
    const file = name ?? `${provider}-${OWN(email)}.json`;
    const at = stamp();
    credentials.set(file, { name: file, provider, email, note, auth_index: `idx-${file}`, created_at: at, modtime: at, status });
    if (prefix) prefixes.set(file, prefix);
    return file;
  }

  const handle = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text === "" ? null : JSON.parse(text);
    requests.push({ method: req.method, path: url.pathname, body });
    const send = (code, value) => {
      const out = JSON.stringify(value);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(out) });
      res.end(out);
    };
    if (req.headers.authorization !== `Bearer ${managementKey}`) return send(401, { error: "invalid management key" });
    const route = url.pathname.replace(/^\/v8\/management/, "");

    // `entry.refresh_error` is what the provider answers a renewal with; none renews the sign-in.
    if (req.method === "POST" && route === "/credentials/refresh") {
      const entry = credentials.get(body?.name);
      if (!entry) return send(404, { error: "auth file not found" });
      if (entry.refresh_error) return send(500, { error: entry.refresh_error });
      return send(200, { ok: true });
    }
    // Off and on again: the one thing that drops the error an earlier sign-in left on the record (measured on v8.0.40, where enabling alone keeps it unusable).
    if (req.method === "PATCH" && route === "/credentials/status") {
      const entry = credentials.get(body?.name);
      if (!entry) return send(404, { error: "auth file not found" });
      if (body.disabled === false && entry.disabled && !entry.stuck) Object.assign(entry, { status: undefined, status_message: undefined });
      entry.disabled = body.disabled;
      return send(200, { status: "ok", disabled: body.disabled });
    }
    if (req.method === "GET" && route === "/credentials") return send(200, { files: [...credentials.values()].map(listed) });
    if (req.method === "PATCH" && route === "/credentials/fields") {
      const entry = credentials.get(body?.name);
      if (!entry) return send(404, { error: "credential not found" });
      if (typeof body.note === "string") entry.note = body.note;
      if (typeof body.prefix === "string") prefixes.set(entry.name, body.prefix);
      entry.modtime = stamp();
      return send(200, { status: "ok" });
    }
    if (req.method === "DELETE" && route === "/credentials") {
      const name = url.searchParams.get("name");
      if (!credentials.delete(name)) return send(404, { error: "credential not found" });
      prefixes.delete(name);
      return send(200, { status: "ok" });
    }

    if (req.method === "GET" && route === "/oauth/auth-url") {
      const provider = url.searchParams.get("provider");
      if (!["claude", "codex"].includes(provider)) return send(400, { error: "unsupported provider" });
      const state = `state-${provider}-${(counter += 1)}`;
      sessions.set(state, { provider, phase: "wait" });
      const authorize = provider === "claude" ? "https://claude.ai/oauth/authorize" : "https://auth.openai.com/oauth/authorize";
      return send(200, { status: "ok", state, url: `${authorize}?client_id=fake&state=${state}` });
    }
    if (req.method === "POST" && route === "/oauth/callback") {
      const session = sessions.get(body?.state);
      if (!session) return send(400, { error: "unknown or expired state" });
      let code = null;
      try {
        code = new URL(body.redirect_url).searchParams.get("code");
      } catch {
        code = null;
      }
      if (!code) return send(400, { error: "the address carries no code" });
      if (failNext) {
        Object.assign(session, { phase: "error", error: failNext });
        failNext = null;
        return send(200, { status: "ok" });
      }
      const email = `${code}@example.com`;
      const file = `${session.provider}-${email}.json`;
      const at = stamp();
      const before = credentials.get(file);
      // The real proxy writes the whole file again: a sign-in of an account that is already there loses its prefix and note.
      credentials.set(file, { name: file, provider: session.provider, email, note: "", auth_index: before?.auth_index ?? `idx-${file}`, created_at: at, modtime: at, status: before?.status, status_message: before?.status_message, stuck: before?.stuck });
      prefixes.delete(file);
      session.phase = "ok";
      return send(200, { status: "ok" });
    }
    if (req.method === "GET" && route === "/oauth/status") {
      const session = sessions.get(url.searchParams.get("state"));
      if (!session) return send(200, { status: "error", error: "unknown or expired state" });
      return send(200, session.phase === "error" ? { status: "error", error: session.error } : { status: session.phase });
    }
    if (req.method === "DELETE" && route === "/oauth/session") {
      sessions.delete(url.searchParams.get("state"));
      return send(200, { status: "ok" });
    }

    if (req.method === "POST" && route === "/requests/api-call") {
      const entry = [...credentials.values()].find((candidate) => candidate.auth_index === body?.auth_index);
      if (!entry) return send(404, { error: "auth not found" });
      const answer = usage.get(entry.name);
      if (answer === undefined) return send(200, { status_code: 404, header: {}, body: "{}" });
      if (answer instanceof Error) return send(200, { status_code: 429, header: {}, body: JSON.stringify({ error: "rate limited" }) });
      return send(200, { status_code: 200, header: {}, body: JSON.stringify(answer) });
    }
    return send(404, { error: "not found" });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      res.writeHead(500);
      res.end(String(err?.message ?? err));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    credentials,
    prefixes,
    usage,
    sessions,
    add,
    /** The next callback ends its sign-in in `error` with this message. */
    failNextSignIn: (message) => {
      failNext = message;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/** The provider's usage bodies as the proxy relays them: Anthropic's `oauth/usage` and ChatGPT's `wham/usage`. */
export const claudeUsage = ({ five, week, fiveResetsAt = "2026-10-23T18:00:00Z", weekResetsAt = "2026-10-28T09:00:00Z" }) => ({
  five_hour: { utilization: five * 100, resets_at: fiveResetsAt },
  seven_day: { utilization: week * 100, resets_at: weekResetsAt },
});
export const codexUsage = ({ five, week, fiveResetAt = 1792778400, weekResetAt = 1793178000 }) => ({
  rate_limit: {
    primary_window: { used_percent: five * 100, limit_window_seconds: 18000, reset_at: fiveResetAt },
    secondary_window: { used_percent: week * 100, limit_window_seconds: 604800, reset_at: weekResetAt },
  },
});
