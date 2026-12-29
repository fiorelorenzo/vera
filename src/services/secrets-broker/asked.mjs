// What a service of the installation asks for when it uses it: the credentials it used to be given a copy of (`askedRefs`, `secrets/asked-names.mjs`). The broker
// opens each at every ask, from the tenant file and the credentials as they are now, so a changed or removed value is what the next ask gets. The audit trail holds
// the first refusal of each service and reason as it happens and counts the others of its hour into one line, holds what was given as one line for each service and name
// in an hour, with how many times, and never a value.
import { statSync } from "node:fs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { askedRefs } from "../../secrets/asked-names.mjs";
import { clientsDir } from "../../tenant/install.mjs";

const HOUR = 3_600_000;

/** @param {{ current: () => Promise<{ tenant: object | null }>, audit: { record: Function }, env?: NodeJS.ProcessEnv, now?: () => number, log?: (line: object) => void }} deps */
export function createAskedCredentials({ current, audit, env = process.env, now = Date.now, log = () => {} }) {
  /** What was given and not yet written: `service name` to `{ service, name, since, count }`. */
  const given = new Map();
  /** The refusals after the first of an hour, by service and reason: anybody on the host can cause one, so they may not lengthen the chain by a line each. */
  const refused = new Map();
  const entry = (service, name, outcome, detail) => audit.record({ actor: { role: "service" }, action: "credential.ask", target: name === null ? null : name.slice(0, 80), outcome, detail: { ...(service ? { service } : {}), ...detail } });

  /** Writes the line of each hour that is over, or of every open one (`all`, when the broker stops). */
  function flush(all = false) {
    const over = ({ since }) => all || now() - since >= HOUR;
    for (const [key, open] of given) {
      if (!over(open)) continue;
      entry(open.service, open.name, "ok", { count: open.count, since: new Date(open.since).toISOString() });
      given.delete(key);
    }
    for (const [key, open] of refused) {
      if (!over(open)) continue;
      if (open.count > 0) entry(open.service, null, open.outcome, { reason: open.reason, count: open.count, since: new Date(open.since).toISOString() });
      refused.delete(key);
    }
  }

  /** Writes or counts a refusal. It never throws: what is refused is answered as refused whether or not the trail can be written. */
  function refuse(service, name, outcome, reason) {
    try {
      flush();
      const key = `${service} ${reason}`;
      const open = refused.get(key);
      if (open) {
        open.count += 1;
        return;
      }
      entry(service, name, outcome, { reason });
      refused.set(key, { service, outcome, reason, since: now(), count: 0 });
    } catch (error) {
      log({ level: "error", msg: "a refusal could not be written to the audit trail", service, reason, error: String(error.message).slice(0, 200) });
    }
  }

  /** Whether the file of `name` is not there at all, as for a provider nobody gave a key: one that is there and does not open is something else. */
  function absent(tenant, name) {
    const ref = tenant.credentials[name];
    if (!ref) return false;
    try {
      statSync(resolveCredentialPath(clientsDir(env), tenant, ref));
      return false;
    } catch (error) {
      return error.code === "ENOENT";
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
    refuseKey: () => refuse(null, null, "denied", "the key is not an asking service's"),
    /** The value of `name`, for `service`: `{ name, value }`. */
    async ask(service, name) {
      if (typeof name !== "string") {
        refuse(service, null, "denied", "the name is not a string");
        throw new BrokerError(400, "invalid", "the name is not a string");
      }
      const tenant = await served();
      if (!askedRefs(service, tenant).includes(name)) {
        refuse(service, name, "denied", "not a name of this service");
        throw new BrokerError(403, "forbidden", `${service} does not ask for that name`);
      }
      let value;
      try {
        value = credentialReader(tenant, env)(name);
      } catch {
        refuse(service, name, "failed", "the value cannot be read");
        throw new BrokerError(409, "not_set", `the credential ${name} has no value that can be read`);
      }
      flush();
      const key = `${service} ${name}`;
      const open = given.get(key) ?? { service, name, since: now(), count: 0 };
      open.count += 1;
      given.set(key, open);
      return { name, value };
    },
    /** Whether each name `service` asks for would be given, with no value, and which have no file at all: what `doctor` asks with the service's own key. */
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
            return { name, ok: false, ...(absent(tenant, name) && { provided: false }) };
          }
        }),
      };
    },
  };
}
