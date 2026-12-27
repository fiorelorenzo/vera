// What erasing a person takes out of the tenant file (`erase.mjs`): every place that names their address (`../../tenant/address-slots.mjs`), what is theirs
// (voices, connectors, keys) with the mounts and lists that name it, and the credentials nothing else uses. Pure: no I/O.
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { refsOfServer } from "./servers.mjs";

const array = (value) => (Array.isArray(value) ? value : []);

/**
 * @param {object} config the parsed tenant file
 * @param {string[]} addresses the person's, the ones that are theirs alone
 * @returns {{ ops: object[], voiceFiles: string[], goneVoices: string[], secretEntries: Array<[string, object]>, refs: string[], connectors: number, roster: number }}
 *   `ops` in an order whose list indices stay right as they are applied; `refs` are the `credentials:` entries the change removes
 */
export function eraseConfigOps(config, addresses) {
  const wanted = new Set(addresses.map(normalizeEmail).filter(Boolean));
  const empty = { ops: [], voiceFiles: [], goneVoices: [], secretEntries: [], refs: [], connectors: 0, roster: 0 };
  if (wanted.size === 0) return empty;
  const same = (value) => wanted.has(normalizeEmail(value));
  const after = structuredClone(config ?? {});
  const ops = [];
  let connectors = 0;
  let roster = 0;
  const set = (path, value) => {
    ops.push({ op: "set", path, value });
    let node = after;
    for (const key of path.slice(0, -1)) node = node[key];
    node[path.at(-1)] = value;
  };

  const voices = array(config?.voices);
  const servers = array(config?.servers);
  const goneVoices = new Set(voices.filter((voice) => same(voice?.owner)).map((voice) => voice.id));
  const goneServers = new Set(servers.filter((server) => same(server?.owner)).map((server) => server.name));
  const namesGone = (key) => goneServers.has(key) || [...goneServers].some((name) => typeof key === "string" && key.endsWith(`_mcp_${name}`));

  voices.forEach((voice, i) => {
    if (goneVoices.has(voice.id)) return;
    for (const field of ["servers", "eager"]) {
      const kept = array(voice[field]).filter((key) => !namesGone(key));
      if (kept.length !== array(voice[field]).length) set(["voices", i, field], kept);
    }
    for (const field of ["deny", "keep"]) {
      for (const name of Object.keys(voice[field] ?? {})) if (goneServers.has(name)) ops.push({ op: "unset", path: ["voices", i, field, name] });
    }
    const children = array(voice.subagents?.childVoices);
    const keptChildren = children.filter((id) => !goneVoices.has(id));
    if (keptChildren.length !== children.length) set(["voices", i, "subagents", "childVoices"], keptChildren);
  });

  const lists = (holder, path) => {
    for (const [field, gone] of [["voices", goneVoices], ["connectors", goneServers]]) {
      const kept = array(holder?.[field]).filter((name) => !gone.has(name));
      if (kept.length !== array(holder?.[field]).length) set([...path, field], kept);
    }
  };
  array(config?.roles).forEach((role, i) => {
    const members = array(role?.members).filter((member) => !same(member));
    if (members.length !== array(role?.members).length) {
      set(["roles", i, "members"], members);
      roster += 1;
    }
    lists(role, ["roles", i]);
  });
  const beside = array(config?.access?.member?.members);
  if (beside.some(same)) {
    set(["access", "member", "members"], beside.filter((member) => !same(member)));
    roster += 1;
  }
  lists(config?.access?.member, ["access", "member"]);

  array(config?.models?.providers).forEach((provider, i) => {
    const grants = array(provider?.grants).filter((grant) => !same(grant?.who));
    if (grants.length !== array(provider?.grants).length) {
      set(["models", "providers", i, "grants"], grants);
      roster += 1;
    }
  });
  array(config?.code?.installations).forEach((installation, i) => {
    const delegators = array(installation?.delegators).filter((delegator) => !same(delegator?.person) && !same(delegator?.email));
    if (delegators.length !== array(installation?.delegators).length) {
      set(["code", "installations", i, "delegators"], delegators);
      roster += 1;
    }
  });

  const refs = new Set();
  const senders = array(config?.inbox?.senders);
  const keptSenders = senders.filter((sender) => !same(sender?.email));
  if (keptSenders.length !== senders.length) {
    roster += 1;
    if (keptSenders.length > 0) {
      for (const sender of senders) if (same(sender.email) && sender.tokenRef) refs.add(sender.tokenRef);
      set(["inbox", "senders"], keptSenders);
    } else {
      // The last route stays, since the features that post need one, but it delivers to the owner and names nobody.
      const ownerId = config?.access?.ownerUserId;
      if (!ownerId) throw new Error("this person's inbox sender is the only one and no owner id is recorded to hand it to: add another sender or access.ownerUserId to the tenant file");
      senders.forEach((_sender, index) => {
        ops.push({ op: "unset", path: ["inbox", "senders", index, "email"] });
        ops.push({ op: "set", path: ["inbox", "senders", index, "userId"], value: ownerId });
      });
    }
  }

  const secretEntries = [];
  for (const [name, secret] of Object.entries(config?.secrets ?? {})) {
    if (same(secret?.owner)) {
      secretEntries.push([name, secret]);
      if (secret.credential) refs.add(secret.credential);
      ops.push({ op: "unset", path: ["secrets", name] });
      delete after.secrets[name];
      connectors += 1;
      continue;
    }
    const grants = array(secret?.grants).filter((grant) => !same(grant?.person));
    if (grants.length !== array(secret?.grants).length) {
      set(["secrets", name, "grants"], grants);
      roster += 1;
    }
  }

  for (let i = servers.length - 1; i >= 0; i -= 1) {
    if (!goneServers.has(servers[i]?.name)) continue;
    for (const ref of refsOfServer(servers[i])) refs.add(ref);
    ops.push({ op: "unset", path: ["servers", i] });
    after.servers.splice(i, 1);
    connectors += 1;
  }
  const voiceFiles = [];
  for (let i = voices.length - 1; i >= 0; i -= 1) {
    if (!goneVoices.has(voices[i]?.id)) continue;
    for (const file of [voices[i].prompt, voices[i].avatar?.logo]) if (typeof file === "string") voiceFiles.push(file);
    ops.push({ op: "unset", path: ["voices", i] });
    after.voices.splice(i, 1);
    connectors += 1;
  }

  // A credential or a voice's file something else still names stays.
  const { credentials: _listed, ...rest } = after;
  const still = JSON.stringify(rest);
  const unused = [...refs].filter((ref) => Object.hasOwn(config?.credentials ?? {}, ref) && !still.includes(JSON.stringify(ref)));
  for (const ref of unused) ops.push({ op: "unset", path: ["credentials", ref] });
  return { ops, voiceFiles: voiceFiles.filter((file) => !still.includes(JSON.stringify(file))), goneVoices: [...goneVoices], secretEntries, refs: unused, connectors, roster };
}
