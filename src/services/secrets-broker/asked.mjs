// What a service of the installation asks for when it uses it: the credentials it used to be given a copy of (`askedRefs`, `secrets/asked-names.mjs`). The broker
// opens each at every ask, from the tenant file and the credentials as they are now, so a changed or removed value is what the next ask gets. Every ask is in the
// audit trail by the service and the name, never the value.
import { BrokerError } from "../../secrets/broker-client.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { askedRefs } from "../../secrets/asked-names.mjs";

/** @param {{ current: () => Promise<{ tenant: object | null }>, audit: { record: Function }, env?: NodeJS.ProcessEnv }} deps */
export function createAskedCredentials({ current, audit, env = process.env }) {
  async function served() {
    const { tenant } = await current();
    if (tenant === null) throw new BrokerError(503, "unavailable", "the tenant file does not load");
    return tenant;
  }

  return {
    /** The value of `name`, for `service`: `{ name, value }`. */
    async ask(service, name) {
      const tenant = await served();
      const record = (outcome, reason) => audit.record({ actor: { role: "service" }, action: "credential.ask", target: String(name).slice(0, 80), outcome, detail: { service, ...(reason ? { reason } : {}) } });
      if (!askedRefs(service, tenant).includes(name)) {
        record("denied", "not a name of this service");
        throw new BrokerError(403, "forbidden", `${service} does not ask for that name`);
      }
      let value;
      try {
        value = credentialReader(tenant, env)(name);
      } catch {
        record("failed", "the value cannot be read");
        throw new BrokerError(409, "not_set", `the credential ${name} has no value that can be read`);
      }
      // The entry comes first: a value that cannot be recorded as given is not given.
      record("ok");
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
