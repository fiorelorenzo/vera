// Where a program runs apart from the service that asks for it: a container today, a microVM or a virtual machine tomorrow
// (docs/develop/runtime.md). A caller holds a runtime and never an engine, so that what is underneath changes without it. This file is in
// `runner/`, the one place both sides may read: the runner imports nothing from `src/` and runs on a person's machine, while the installation
// already reads `runner/` and carries it in its services image.
//
// An adapter says what it can do (`can`) and has exactly the verbs of that, so a caller asks before and never learns it from an error. It
// also says which fields of a spec and which limits it takes: any other is refused, never dropped.
//
//   spec = { owner, name?, image, command?, env?, secrets?, cwd?, stdin?, nested?, offline?, mounts?, disks?, limits?, port?, outbound? }
//     owner     { tenant, person, use }: whose it is; `person` is null where it is nobody's in particular
//     secrets   variables that reach the program and no command line
//     mounts    [{ from, to, readOnly? }]: directories of the side that asks
//     disks     [{ disk, to }]: disks that outlive it, of an adapter with `can.disks`
//     limits    { memory, cpus?, pids?, output? }: memory and output (what is kept of what it prints) in bytes or the engine's size form
//     port      { host, inside }: the loopback port it answers on, which the caller chose
//     outbound  absent: closed. Else one of the forms the adapter takes: { allow: [host] | "public" }, { proxy: dir }, { open: true | network }
//
// Two things a caller does with an instance that does not depend on a port it chose or on a directory it shares with it, so that the same
// caller works where neither exists: `call` it (`can.call`), and put a file in and read one out (`can.files`).
//
//   call(handle, { method, path, headers, body, signal })  one HTTP request to what the instance serves to its caller alone: resolves with the
//                                                          response (a stream of `node:http`'s kind); the caller bounds its time and length
//   put(handle, name, bytes)        one new file of its own documents, by name, never over one that is there
//   read(handle, name, { maxBytes })  that file's bytes, or null when there is no plain file of that name of at most `maxBytes`; it follows no link
//   used(handle)                    the bytes the instance has written where it can write outside its memory, `Infinity` when it cannot be told

export const USES = Object.freeze(["browser", "file-run", "check", "card-run", "desktop"]);

/** What an adapter may do beyond `create` and `destroy`, and the verbs that come with each. */
const VERBS = Object.freeze({
  job: ["start", "wait", "kill", "output"], // runs to an end; its exit code and output are collected
  attach: ["attach"], // a process of the caller whose stdin, stdout and exit are the program's
  service: ["start", "exited", "nameLimit"], // stays up
  suspend: ["suspend", "resume"], // stops with its disk kept, and goes on
  disks: ["disks"],
  sweep: ["list"], // what is left after a crash
  call: ["call"], // answers HTTP to its caller alone
  files: ["put", "read", "used"],
});

/** Throws unless the spec says whose it is and asks only for what the adapter does: before anything is made. */
function assertSpec({ owner, port, outbound, ...asked }, can) {
  const named = (value) => typeof value === "string" && value !== "";
  if (!named(owner?.tenant) || !(owner.person === null || named(owner.person)) || !USES.includes(owner.use)) throw new Error("a runtime belongs to a tenant, a person or nobody, and one of its uses");
  if (port !== undefined && !can.port) throw new Error("this runtime publishes no port");
  if (outbound !== undefined) {
    const forms = Object.keys(outbound);
    if (forms.length !== 1 || !can.outbound.includes(forms[0])) throw new Error(`this runtime opens no way out of the form ${forms.join(", ") || "given"}`);
  }
  const extra = (given = {}, taken) => Object.keys(given).find((key) => given[key] !== undefined && !taken.includes(key));
  const field = extra(asked, can.takes);
  if (field) throw new Error(`this runtime takes no ${field}`);
  const limit = extra(asked.limits, can.limits);
  if (limit) throw new Error(`this runtime takes no limit on ${limit}`);
  const secret = can.secrets && extra(asked.secrets, can.secrets);
  if (secret) throw new Error(`this runtime takes no secret called ${secret}`);
}

/**
 * An adapter: `can` is `{ job?, attach?, service?, suspend?, disks?, sweep?, call?, files?, port?, outbound: [forms], takes: [fields],
 * limits: [keys], secrets?: [names] }` (`takes`: the spec's fields beyond `owner`, `port` and `outbound`; `secrets`: where only those names
 * reach the program), `verbs` what goes with it (and any helper of its own).
 */
export function defineRuntime(can, verbs) {
  const wanted = new Set(["create", "destroy", ...Object.entries(VERBS).flatMap(([capability, list]) => (can[capability] ? list : []))]);
  for (const verb of new Set([...wanted, ...Object.values(VERBS).flat()])) {
    if (wanted.has(verb) !== (verbs[verb] !== undefined)) throw new Error(`a runtime ${wanted.has(verb) ? "that can lacks" : "that cannot has"} the verb ${verb}`);
  }
  const abilities = Object.freeze(Object.fromEntries(Object.entries(can).map(([key, value]) => [key, Array.isArray(value) ? Object.freeze([...value]) : value])));
  return Object.freeze({
    ...verbs,
    can: abilities,
    create(spec) {
      assertSpec(spec, abilities);
      return verbs.create(spec);
    },
  });
}
