// What one person of a tenant file is answered about what they may do: the rule's answers in one matrix, read by the head's parity spec
// (`services/__tests__/tenantAccess.spec.js`) and by the committed answer sheets (`access-sheet.mjs`). It imports no package, so the fork's CI
// job, which installs only the fork's dependencies, can run it.
import { ACCOUNT_KINDS, CAPABILITIES, accountAccess, can, canPickVoice, canUseConnector, canUseVoice, cannotConnect, mayConnectSome, modelsOf, normalizeEmail, roleOf, sectionsOf } from "./capabilities.mjs";
import { callerOf, canReachServer, ownsRecord } from "./scope.mjs";

/** A voice and a connector no file defines: reached only by whoever holds every one. */
export const UNLISTED = "not-in-the-file";
/** An address no file names. */
export const STRANGER = "nobody@example.invalid";

/** Every address the file names, sorted, then a stranger and no address. */
export function peopleOfFile(tenant) {
  const named = [
    tenant.access?.owner,
    ...(tenant.roles ?? []).flatMap((role) => role.members ?? []),
    ...(tenant.voices ?? []).map((voice) => voice.owner),
    ...(tenant.servers ?? []).map((server) => server.owner),
    ...Object.values(tenant.secrets ?? {}).flatMap((secret) => [secret.owner, ...(secret.grants ?? []).map((grant) => grant.person)]),
    ...(tenant.models?.providers ?? []).flatMap((provider) => (provider.grants ?? []).map((grant) => grant.who)),
    ...(tenant.inbox?.senders ?? []).map((sender) => sender.email),
  ];
  const addresses = named.map(normalizeEmail).filter((email) => email.includes("@"));
  return [...[...new Set(addresses)].sort(), STRANGER, ""];
}

/** What `who` may do, by `capabilities.mjs` and `scope.mjs`, over these voices and servers. */
export function answersOf(
  tenant,
  who,
  { voices = [...(tenant.voices ?? []).map((voice) => voice.id), UNLISTED], servers = [...(tenant.servers ?? []).map((server) => server.name), UNLISTED] } = {},
) {
  const held = roleOf(tenant, who);
  return {
    kind: held.kind,
    roles: [held.name],
    grants: CAPABILITIES.filter((capability) => can(tenant, who, capability)),
    accounts: Object.fromEntries(ACCOUNT_KINDS.map((kind) => [kind, accountAccess(tenant, who, kind)])),
    cannotConnect: cannotConnect(tenant, who),
    mayConnectSome: mayConnectSome(tenant, who),
    voices: voices.filter((voice) => canUseVoice(tenant, who, voice)),
    connectors: servers.filter((server) => canUseConnector(tenant, who, server)),
    reaches: servers.filter((server) => canReachServer(tenant, { email: normalizeEmail(who) }, server)),
    sections: [...sectionsOf(tenant, who)],
    models: modelsOf(tenant, who),
    voicePicker: canPickVoice(tenant, who),
  };
}

/** Whether `who` (`{ id, email }`) owns a record stamped each of `stamps` (null: no stamp), in their order. */
export function ownershipOf(tenant, who, stamps) {
  const caller = who.id === "" ? { userId: "", email: normalizeEmail(who.email) } : callerOf(tenant, { userId: who.id, email: who.email });
  return stamps.map((stamp) => ownsRecord(caller, stamp ?? undefined));
}
