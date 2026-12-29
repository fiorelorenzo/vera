// The Settings service's part of a person's export (`../../erasure`): the mirror of what `erase.mjs` removes, by name and address. No token, password,
// key or cookie of anything is read into it: an account or a connector is said by what it is called.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { safeName } from "../../erasure/bundle.mjs";
import { erasureTargets } from "../../erasure/registry.mjs";
import { asFiled } from "../../erasure/route.mjs";
import { ROLE_MEMBER, normalizeEmail } from "../../tenant/capabilities.mjs";
import { hostedOf } from "../../tenant/hosted-servers.mjs";

/** The Google accounts whose token files are under `dir`, by the address each is named with; nothing is read of them. */
function addressesUnder(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    if (entry.isDirectory()) return addressesUnder(join(dir, entry.name));
    const name = /^(.+@.+)\.json$/.exec(entry.name)?.[1];
    if (!name) return [];
    try {
      return [decodeURIComponent(name).toLowerCase()];
    } catch {
      return [name.toLowerCase()];
    }
  });
}

/** Where a connector points, without what an address may carry: a key is often part of the path or the query. */
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/**
 * @param {{
 *   accounts: { exportPerson: Function }, browsers: { listPerson: Function }, repositories?: { exportPerson: Function } | null,
 *   plans?: { find: Function } | null, tenantNow: () => Promise<object | null>, dataDir: string,
 * }} deps
 */
export function settingsExporters({ accounts, browsers, repositories = null, plans = null, tenantNow, dataDir }) {
  const loaded = async () => {
    const tenant = await tenantNow();
    if (tenant === null) throw new Error("the configuration does not load");
    return tenant;
  };
  const owned = (person, list) => (list ?? []).filter((each) => person.addresses.includes(normalizeEmail(each.owner)));

  return {
    async browsers(whole, out) {
      const person = asFiled(whole);
      const profiles = await browsers.listPerson(person.addresses);
      if (profiles.length > 0) await out.json("settings/browser profiles.json", profiles);
    },

    async "linked-accounts"(whole, out) {
      const person = asFiled(whole);
      const tenant = await loaded();
      const messaging = ["openwa", "telegram"].flatMap((kind) => owned(person, hostedOf(tenant, kind)).map((server) => ({ kind: kind === "openwa" ? "whatsapp" : kind, name: server.hosted.account ?? server.name })));
      const google = [
        ...new Set([
          ...owned(person, hostedOf(tenant, "google-workspace")).flatMap((server) => [server.hosted.email, ...addressesUnder(join(dataDir, "gws-accounts", server.name))]),
          ...addressesUnder(join(dataDir, "gws")).filter((address) => person.addresses.includes(address)),
        ].filter(Boolean)),
      ];
      const { plans: theirPlans, keys, preference } = await accounts.exportPerson(person);
      const github = repositories ? await repositories.exportPerson(person.userId) : { login: null, linked: [] };
      const linked = { messaging, google, plans: theirPlans, ownModelKeys: keys, modelPreference: preference, github };
      if (messaging.length + google.length + theirPlans.length + keys.length + github.linked.length > 0 || github.login || preference) await out.json("settings/linked accounts.json", linked);
    },

    async connectors(whole, out) {
      const person = asFiled(whole);
      const tenant = await loaded();
      const connectors = owned(person, tenant.servers).map((server) => ({ name: server.name, title: server.title ?? null, address: originOf(server.transport?.url) }));
      const voices = owned(person, tenant.voices).map((voice) => ({ id: voice.id, name: voice.name ?? voice.title ?? null }));
      const keys = Object.entries(tenant.secrets ?? {}).filter(([, secret]) => person.addresses.includes(normalizeEmail(secret?.owner))).map(([name, secret]) => ({ name, type: secret.type ?? null, note: secret.note ?? null }));
      if (connectors.length + voices.length + keys.length > 0) await out.json("settings/connectors and voices.json", { connectors, voices, keys });
    },

    async roster(whole, out) {
      const person = asFiled(whole);
      const tenant = await loaded();
      const mine = (value) => person.addresses.includes(normalizeEmail(value));
      const entries = {
        roles: [...(tenant.roles ?? []).filter((role) => (role.members ?? []).some(mine)).map((role) => role.name), ...((tenant.access?.member?.members ?? []).some(mine) ? [ROLE_MEMBER] : [])],
        modelGrants: (tenant.models?.providers ?? []).filter((provider) => (provider.grants ?? []).some((grant) => mine(grant.who))).map((provider) => provider.label ?? provider.id),
        notificationRoute: (tenant.inbox?.senders ?? []).some((sender) => mine(sender.email)),
        keyGrants: Object.entries(tenant.secrets ?? {}).filter(([, secret]) => (secret?.grants ?? []).some((grant) => mine(grant.person))).map(([name]) => name),
        delegatesCards: (tenant.code?.installations ?? []).filter((installation) => (installation.delegators ?? []).some((each) => mine(each.person) || mine(each.email))).map((installation) => installation.id ?? installation.kind),
      };
      if (entries.roles.length + entries.modelGrants.length + entries.keyGrants.length + entries.delegatesCards.length > 0 || entries.notificationRoute) await out.json("settings/roles and grants.json", entries);
    },

    /** With planning off nothing answers for their plans, so they come from here, as `erase.mjs` removes them from here. */
    ...(plans
      ? {
          async plans({ userId }, out) {
            if (erasureTargets(await loaded()).services.planning) return;
            for (const { wake: _wake, by: _by, ...plan } of await plans.find({ by: userId }, { all: true })) await out.json(`plans/${safeName(plan.title)} (${plan.id}).json`, plan);
          },
        }
      : {}),
  };
}
