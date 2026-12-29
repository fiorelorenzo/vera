// A service's side of asking the secrets broker for a credential when it uses it (`../services/secrets-broker/asked.mjs`), instead of reading a copy of its file.
// The value is held in memory for a short, bounded time and is never written. What holds:
//   - for `freshMs` the held value is used with no ask; after that the broker is asked again, so a changed or revoked key is seen within it;
//   - a broker that does not answer (down, restarting) is no revocation: the held value stays in use until `holdMs` after it was last given, which is the longest a
//     revoked key can live with the broker down. It is not asked again for `freshMs`, so a broker that hangs does not slow every call. With nothing to hold the ask
//     is tried again after each of `delays` and then fails, saying so: a `ServiceUnavailableError`, which a job nobody is waiting for holds on until it can be asked;
//   - a broker that refuses (the name is not this service's, its key is not accepted, the value is gone) lets go of what was held at once.
import { readFileSync } from "node:fs";
import { ServiceUnavailableError } from "../providers/service-subscription.mjs";
import { brokerUrlFor } from "./broker-key.mjs";
import { askedRefs } from "./asked-names.mjs";
import { credentialReader } from "./credential-reader.mjs";

export const ASK_KEY_FILE_ENV = "VERA_ASK_KEY_FILE";

class Unanswered extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{ service: string, env?: NodeJS.ProcessEnv, url?: string, keyFile?: string, fetchFn?: typeof fetch, now?: () => number, wait?: (ms: number) => Promise<unknown>,
 *   freshMs?: number, holdMs?: number, timeoutMs?: number, delays?: number[] }} options `keyFile` is read at each ask, so a key written into it is used with no restart. (One
 *   deleted and made again is a new file, which a container mounted with the old one does not see: the render's inputs digest has `up` start it again.)
 * @returns {(name: string) => Promise<string>} the value of the credential `name`
 */
export function createAskedReader({ service, env = process.env, url = brokerUrlFor(env), keyFile = env[ASK_KEY_FILE_ENV], fetchFn = fetch, now = Date.now, wait = sleep, freshMs = 30_000, holdMs = 15 * 60_000, timeoutMs = 2_000, delays = [250, 1_000, 2_000] }) {
  const held = new Map();
  const pending = new Map();

  async function once(name) {
    let answer;
    let body;
    try {
      const key = readFileSync(keyFile, "utf8").trim();
      answer = await fetchFn(`${url}/v1/credentials`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ name }), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      body = await answer.json();
    } catch (error) {
      throw new Unanswered(error?.code === "ENOENT" ? "its key for the secrets broker is missing" : "the secrets broker does not answer");
    }
    if (answer.ok && typeof body?.value === "string" && body.value !== "") return body.value;
    if (answer.status >= 500) throw new Unanswered(`the secrets broker answered ${answer.status}`);
    throw new Error(answer.status === 401 ? "the secrets broker does not accept its key" : String(body?.message ?? `the secrets broker answered ${answer.status}`).slice(0, 200));
  }

  const usable = (name, ms) => {
    const have = held.get(name);
    return have && now() - have.at < ms ? have : null;
  };

  async function ask(name) {
    const have = usable(name, holdMs);
    if (have && now() - have.checked < freshMs) return have.value;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const value = await once(name);
        held.set(name, { value, at: now(), checked: now() });
        return value;
      } catch (error) {
        const still = error instanceof Unanswered ? usable(name, holdMs) : null;
        if (still) {
          still.checked = now();
          return still.value;
        }
        if (!(error instanceof Unanswered) || attempt >= delays.length) {
          held.delete(name);
          const message = `${service} cannot get the credential ${name}: ${error.message}`;
          throw error instanceof Unanswered ? new ServiceUnavailableError(message, "secrets_broker_unanswered") : new Error(message);
        }
        await wait(delays[attempt]);
      }
    }
  }

  // Calls that want one value at the same moment ask for it once.
  return (name) => {
    let asked = pending.get(name);
    if (!asked) {
      asked = ask(name).finally(() => pending.delete(name));
      pending.set(name, asked);
    }
    return asked;
  };
}

/**
 * How a service reads its credentials: the names it asks the broker for (`askedRefs`) are asked, the others are read from its copy. For `createPersonJobs`'s
 * `readCredentialFor`.
 */
export function askingReader(service, { env = process.env, ...options } = {}) {
  const ask = createAskedReader({ service, env, ...options });
  return (tenant) => {
    const names = askedRefs(service, tenant);
    const read = credentialReader(tenant, env);
    return (name) => (names.includes(name) ? ask(name) : read(name));
  };
}
