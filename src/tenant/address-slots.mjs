// Every place a tenant file keys a person by their email address, in one list. Roles and every personal tie are keyed by address
// (`capabilities.mjs`, `scope.mjs`), so a person whose address changes at the provider silently becomes a member and loses what
// was theirs until each of these slots is moved. Changing an address (`settings.changeAddress`) rewrites exactly these slots, and the
// doctor's `people-addresses` row reads what a head user holds through them, so a field added here is moved and checked by both.
//
// A slot is `{ path, kind, email }`: where in the file it is (the path an operation sets), what it is, and the address it holds
// (lowercase). It reads a parsed tenant or the file's own YAML object alike, because both carry the same shape.
import { normalizeEmail } from "./capabilities.mjs";

/** `role:<name>` and `service:<id>` are who a model grant names besides a person. */
const isPerson = (who) => typeof who === "string" && who.includes("@") && !/^(role|service):/i.test(who.trim());

/**
 * The slots of `config` that hold an address.
 * @param {object|null|undefined} config a loaded tenant, or the parsed tenant file
 * @returns {Array<{ path: Array<string|number>, kind: "owner"|"member"|"voice"|"server"|"sender"|"model-grant"|"secret"|"secret-grant"|"delegator", email: string }>}
 */
export function addressSlots(config) {
  const slots = [];
  const add = (path, kind, value) => {
    const email = normalizeEmail(value);
    if (email !== "") slots.push({ path, kind, email });
  };
  add(["access", "owner"], "owner", config?.access?.owner);
  (config?.roles ?? []).forEach((role, i) => (role?.members ?? []).forEach((member, j) => add(["roles", i, "members", j], "member", member)));
  (config?.access?.member?.members ?? []).forEach((member, j) => add(["access", "member", "members", j], "member", member));
  (config?.voices ?? []).forEach((voice, i) => add(["voices", i, "owner"], "voice", voice?.owner));
  (config?.servers ?? []).forEach((server, i) => add(["servers", i, "owner"], "server", server?.owner));
  (config?.inbox?.senders ?? []).forEach((sender, i) => add(["inbox", "senders", i, "email"], "sender", sender?.email));
  // Who a tracker account delegates for here: `person`, else (Linear) the account's own address. Moving one sets `person`, the tracker's account stays.
  (config?.code?.installations ?? []).forEach((installation, i) => (installation?.delegators ?? []).forEach((delegator, j) => add(["code", "installations", i, "delegators", j, "person"], "delegator", delegator?.person ?? delegator?.email)));
  (config?.models?.providers ?? []).forEach((provider, i) =>
    (provider?.grants ?? []).forEach((grant, j) => {
      if (isPerson(grant?.who)) add(["models", "providers", i, "grants", j, "who"], "model-grant", grant.who);
    }),
  );
  for (const [name, secret] of Object.entries(config?.secrets ?? {})) {
    add(["secrets", name, "owner"], "secret", secret?.owner);
    (secret?.grants ?? []).forEach((grant, j) => add(["secrets", name, "grants", j, "person"], "secret-grant", grant?.person));
  }
  return slots;
}

/** The slots of `config` that hold `email`. */
export function slotsOf(config, email) {
  const wanted = normalizeEmail(email);
  return wanted === "" ? [] : addressSlots(config).filter((slot) => slot.email === wanted);
}

/** Whether the file names `email` anywhere: a role, an owner, an inbox sender, a grant. */
export const isNamed = (config, email) => slotsOf(config, email).length > 0;

/** The operations that move every slot holding `from` to `to`, as the Settings service applies them. */
export const moveOps = (config, from, to) => slotsOf(config, from).map((slot) => ({ op: "set", path: slot.path, value: normalizeEmail(to) }));

/**
 * What a person holds besides their role, by the address the file keys it under: the voices and servers they own, the secrets that are theirs
 * and the inbox senders that deliver to them (push routing). The names are what the doctor prints and the dialog counts.
 * @returns {{ voices: string[], servers: string[], secrets: string[], senders: string[] }}
 */
export function holdingsOf(config, email) {
  const wanted = normalizeEmail(email);
  const same = (value) => wanted !== "" && normalizeEmail(value) === wanted;
  return {
    voices: (config?.voices ?? []).filter((voice) => same(voice?.owner)).map((voice) => String(voice.id)),
    servers: (config?.servers ?? []).filter((server) => same(server?.owner)).map((server) => String(server.name)),
    secrets: Object.entries(config?.secrets ?? {}).filter(([, secret]) => same(secret?.owner)).map(([name]) => name),
    senders: (config?.inbox?.senders ?? []).filter((sender) => same(sender?.email)).map((sender) => String(sender.name)),
  };
}
