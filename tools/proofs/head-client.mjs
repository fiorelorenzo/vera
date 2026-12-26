// What the proofs that sign in to a running installation's head ask of it, run INSIDE the installation (`registry-proof.mjs`, `update-proof.mjs` start the steps in a container
// of the services image, with the installation's root mounted at its own path): the administrator's sign-in, a wait with a deadline, and the Settings service's door as the head
// calls it (the head's key and the administrator's signed identity).
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { signIdentity } from "../../src/secrets/identity.mjs";
import { identityKeyFile, readIdentityKey } from "../../src/secrets/identity-key.mjs";
import { readServiceSigner } from "../../src/secrets/identity-service.mjs";

export const HEAD = "http://127.0.0.1:3080";

export const log = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what, fn, { timeoutMs, everyMs = 2000 }) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    if (Date.now() >= deadline) throw new Error(`${what}: not after ${Math.round(timeoutMs / 1000)} s${last ? ` (last error: ${last.message})` : ""}`);
    await sleep(everyMs);
  }
}

/** The admin's sign-in, from the file the installer wrote it to. */
function loginOf(L) {
  const text = readFileSync(join(L.credentialDir, "librechat-login"), "utf8");
  return { email: text.match(/^email:\s*(.+)$/m)?.[1]?.trim(), password: text.match(/^pass:\s*(.+)$/m)?.[1]?.trim() };
}

// LibreChat answers "Illegal request" to anything without a browser user-agent (tools/evals/client.mjs measured it first).
export const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export async function signIn(L) {
  const { email, password } = loginOf(L);
  const res = await fetch(`${HEAD}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "user-agent": BROWSER_UA }, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`the head refused the administrator's sign-in: ${res.status}`);
  const { token, user } = await res.json();
  return { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA }, user, email };
}

export const tenantOf = (L) => parseYaml(readFileSync(join(L.tenantDir, "tenant.yaml"), "utf8"));

/**
 * The signer of an installation the proof did not make itself: the head's own value, inside one of before wherever the shared secret exists, so a release
 * from before the key pairs and one with them both take it.
 */
export function asTheHead(tenantId) {
  return (who) => {
    const head = readServiceSigner(tenantId, "head");
    const inner = head ? signIdentity(who, head) : null;
    const secret = readIdentityKey(identityKeyFile(tenantId));
    if (!secret) return inner;
    const iat = Math.floor(Date.now() / 1000);
    const claims = Buffer.from(JSON.stringify({ ...who, iat, exp: iat + 60, ...(inner ? { v2: inner } : {}) })).toString("base64url");
    return `v1.${claims}.${createHmac("sha256", secret).update(`v1.${claims}`).digest("base64url")}`;
  };
}

/** Calls of the Settings service as the head makes them: the head's key and the signed identity of the administrator. */
export function settingsClient(L, tenantId, session) {
  const tenant = tenantOf(L);
  const key = readFileSync(join(L.credentialDir, tenant.credentials.SETTINGS_API_KEY), "utf8").trim();
  const identityFor = asTheHead(tenantId);
  const base = `http://127.0.0.1:${tenant.settings?.port ?? 8328}`;
  const who = { uid: session.user?.id ?? session.user?._id ?? "proof", email: session.email, aud: "settings" };
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, "x-vera-identity": identityFor(who), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON: the caller sees the text
    }
    return { status: res.status, json, text };
  };
}
