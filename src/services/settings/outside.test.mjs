// What may be opened outside Vera, written through the Settings service (`outside.mjs`, `../../tenant/outside.mjs`), on the invented `homebase` tenant.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { machineConnectors } from "./machine-connectors.mjs";
import { outsideProblems } from "./outside.mjs";
import { ADMIN, READER, makeSettings } from "./test-support.mjs";

const set = (path, value) => ({ op: "set", path, value });

async function installation(t) {
  const s = await makeSettings();
  t.after(() => s.cleanup());
  const text = async () => (await s.settings.state(ADMIN)).config;
  const connector = (await text()).servers.findIndex((server) => server.name === "linear-homebase");
  return { s, config: text, connector, save: (ops, as = ADMIN) => s.settings.change(as, { ops }) };
}

/** What every person's machines receive from the file: the answer the head's relay asks for, for one machine the file names and one it does not. */
const reach = (tenant) =>
  [tenant.access.owner, "nobody@example.com", ...tenant.roles.flatMap((role) => role.members)].flatMap((email) =>
    ["laptop", "work-laptop"].map((machine) => [email, machine, machineConnectors(tenant, { email }, machine)]),
  );

test("turning access from outside on leaves every paired machine with exactly what it had", async (t) => {
  const { s, save, connector } = await installation(t);
  await save([set(["servers", connector, "machines"], ["admin@example.com/laptop"])]);
  const read = () => parseTenantText(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");
  const before = reach(read());
  await save([set(["features", "outside"], true), set(["outside", "maxDays"], 30)]);
  assert.equal(read().features.outside, true);
  assert.deepEqual(reach(read()), before);
});

test("an installation that never turned it on has it off, and no level", async (t) => {
  const { s } = await installation(t);
  const tenant = parseTenantText(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), "tenant.yaml");
  assert.equal(tenant.features.outside, false);
  assert.deepEqual(tenant.outside, { maxDays: 90, keysWithoutEnd: false });
  assert.ok(tenant.servers.every((server) => server.outside === undefined) && tenant.voices.every((voice) => voice.outside === undefined));
});

test("a level can be chosen and changed, and never unset", async (t) => {
  const { s, save, connector } = await installation(t);
  await save([set(["outside", "memory"], "write"), set(["servers", connector, "outside"], "send")]);
  await save([set(["outside", "memory"], "closed"), set(["servers", connector, "outside"], "read")]);
  const saved = parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  assert.equal(saved.outside.memory, "closed");
  assert.equal(saved.servers[connector].outside, "read");
  await assert.rejects(save([{ op: "unset", path: ["outside", "memory"] }]), { message: /level of memory cannot be unset/ });
  await assert.rejects(save([{ op: "unset", path: ["servers", connector, "outside"] }]), /cannot be unset/);
});

test("memory cannot send, a service takes no level and nobody is let in for more than 90 days", async (t) => {
  const { s, save } = await installation(t);
  await assert.rejects(save([set(["outside", "memory"], "send")]), { status: 422 });
  await assert.rejects(save([set(["outside", "maxDays"], 91)]), { status: 422 });
  const file = parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  file.servers.find((server) => server.name === "watch").outside = "read";
  assert.throws(() => parseTenantText(stringify(file), "tenant.yaml"), /not a connector of the installation/);
});

test("a connector given to a person loses its level with it", async (t) => {
  const { s, save, connector } = await installation(t);
  await save([set(["servers", connector, "outside"], "read")]);
  const before = parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  const after = structuredClone(before);
  delete after.servers[connector].outside;
  assert.equal(outsideProblems(before, after).length, 1);
  after.servers[connector].owner = "admin@example.com";
  assert.deepEqual(outsideProblems(before, after), []);
});

test("a level may be set on the web search and on a local connector, which the head could not add", async (t) => {
  const { s, save } = await installation(t);
  const path = join(s.dir, "tenant.yaml");
  const file = () => parseYaml(readFileSync(path, "utf8"));
  const edited = file();
  const like = edited.servers.find((server) => server.name === "meetings");
  edited.servers.push({ ...like, name: "websearch", transport: { ...like.transport, url: "http://127.0.0.1:8330/mcp" } }, { ...like, name: "local", transport: { kind: "stdio", command: "local-tool", args: [] } });
  edited.voices[0].servers.push("websearch", "local");
  writeFileSync(path, stringify(edited));
  for (const name of ["websearch", "local"]) {
    const index = file().servers.findIndex((server) => server.name === name);
    await save([set(["servers", index, "outside"], "read")]);
    assert.equal(file().servers[index].outside, "read", name);
  }
});

test("undoing a save that set a first level with something else puts the rest back and leaves the level", async (t) => {
  const { s, save, connector } = await installation(t);
  const file = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  const before = file();
  const { commit } = await save([set(["features", "outside"], true), set(["outside", "memory"], "read"), set(["servers", connector, "outside"], "send"), set(["voices", 0, "outside"], "open")]);
  await s.settings.undo(ADMIN, { commit });
  const after = file();
  assert.equal(after.features.outside, before.features.outside);
  assert.equal(after.outside.memory, "read");
  assert.equal(after.servers[connector].outside, "send");
  assert.equal(after.voices[0].outside, "open");
});

test("the state names the connectors that can send", async (t) => {
  const { s } = await installation(t);
  const { sendConnectors } = await s.settings.state(ADMIN);
  assert.ok(sendConnectors.includes("linear-homebase"));
  assert.ok(!sendConnectors.includes("watch") && !sendConnectors.includes("meetings"));
});

test("only who may change settings writes it", async (t) => {
  const { save } = await installation(t);
  await assert.rejects(save([set(["outside", "memory"], "read")], READER), { status: 403 });
});
