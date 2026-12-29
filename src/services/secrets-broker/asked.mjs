// What a service of the installation asks for when it uses it: the credentials it used to be given a copy of (`askedRefs`, `secrets/asked-names.mjs`). The broker
// opens each at every ask, from the tenant file and the credentials as they are now, so a changed or removed value is what the next ask gets. The audit trail holds
// every refusal as it happens, and what was given as one line for each service and name in an hour, with how many times; a value is never in it.
import { BrokerError } from "../../secrets/broker-client.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { askedRefs } from "../../secrets/asked-names.mjs";

const HOUR = 3_600_000;

/** @param {{ current: () => Promise<{ tenant: object | null }>, audit: { record: Function }, env?: NodeJS.ProcessEnv, now?: () => number }} deps */
export function createAskedCredentials({ current, audit, env = process.env, now = Date.now }) {
  /** What was given and not yet written: `service name` to `{ service, name, since, count }`. */
  const given = new Map();
  const entry = (service, name, outcome, detail) => audit.record({ actor: { role: "service" }, action: "credential.ask", target: name === null ? null : String(name).slice(0, 80), outcome, detail: { ...(service ? { service } : {}), ...detail } });

  /** Writes the line of each hour that is over, or of every open one (`all`, when the broker stops). */
  function flush(all = false) {
    for (const [key, { service, name, since, count }] of given) {
      if (!all && now() - since < HOUR) continue;
      entry(service, name, "ok", { count, since: new Date(since).toISOString() });
      given.delete(key);
    }
  }

  async function served() {
    const { tenant } = await current();
    if (tenant === null) throw new BrokerError(503, "unavailable", "the tenant file does not load");
    return tenant;
  }

  return {
    flush,
    /** A key that is no asking service's was presented. */
    refuseKey: () => entry(null, null, "denied", { reason: "the key is not an asking service's" }),
    /** The value of `name`, for `service`: `{ name, value }`. */
    async ask(service, name) {
      const tenant = await served();
      if (!askedRefs(service, tenant).includes(name)) {
        entry(service, name, "denied", { reason: "not a name of this service" });
        throw new BrokerError(403, "forbidden", `${service} does not ask for that name`);
      }
      let value;
      try {
        value = credentialReader(tenant, env)(name);
      } catch {
        entry(service, name, "failed", { reason: "the value cannot be read" });
        throw new BrokerError(409, "not_set", `the credential ${name} has no value that can be read`);
      }
      flush();
      const key = `${service} ${name}`;
      const open = given.get(key) ?? { service, name, since: now(), count: 0 };
      open.count += 1;
      given.set(key, open);
      return { name, value };
    },
    /** Whether each name `service` asks for would be given, with no value: what `doctor` asks with the service's own key. */
    async check(service) {
      const tenant = await served();
      const read = credentialReader(tenant, env);
      return {
        service,
        names: askedRefs(service, tenant).map((name) => {
          try {
            read(name);
            return { name, ok: true };
          } catch {
            return { name, ok: false };
          }
        }),
      };
    },
  };
}
