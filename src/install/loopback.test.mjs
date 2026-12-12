// LOR-768: Hindsight published on the host's loopback for the tools of the same machine (`memory.loopbackPorts`, opt-in): the setting's rules, what the render turns on, and the
// container in compose.yml against its row in the service table.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { parse } from "yaml";
import { hindsightEnv } from "../services/memory-gate/hindsight-compose.mjs";
import { composeProfileLines, profilesFor } from "./render-compose.mjs";
import { LOOPBACK_CONTAINERS, SERVICES, serviceValues } from "./service-spec.mjs";
import { createForward, parseForwards } from "./tcp-forward.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

const loopback = { api: 8888, ui: 9999 };
const withLoopback = (answers = { features: "standard" }) => composeTenant(answers, (t) => { t.memory = { loopbackPorts: loopback }; });
const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });

test("the setting is off by default, and a tenant that sets it gets the forwarder's profile after Hindsight's, and the two ports in compose.env", () => {
  const off = composeTenant({ features: "standard" });
  assert.ok(!profilesFor(off, serviceValues(off, WHERE)).includes("hindsight-loopback"));
  assert.ok(!composeProfileLines(off, { home: "/h", tenantDir: "/t", clientsDir: "/c", env: {}, values: serviceValues(off, WHERE) }).lines.some((l) => l.includes("LOOPBACK")));
  const on = withLoopback();
  const profiles = profilesFor(on, serviceValues(on, WHERE));
  assert.ok(profiles.indexOf("hindsight-loopback") > profiles.indexOf("hindsight"), "published only where Hindsight runs");
  const { lines, services } = composeProfileLines(on, { home: "/h", tenantDir: "/t", clientsDir: "/c", env: {}, values: serviceValues(on, WHERE) });
  assert.ok(lines.includes("ASSISTANT_HINDSIGHT_LOOPBACK_API=8888") && lines.includes("ASSISTANT_HINDSIGHT_LOOPBACK_UI=9999"));
  assert.ok(!services.includes("hindsight-loopback"), "it is given no credentials");
  const other = composeTenant({ features: "standard" }, (t) => { t.memory = { loopbackPorts: { api: 18888, ui: 19999 } }; });
  assert.ok(composeProfileLines(other, { home: "/h", tenantDir: "/t", clientsDir: "/c", env: {}, values: serviceValues(other, WHERE) }).lines.includes("ASSISTANT_HINDSIGHT_LOOPBACK_API=18888"));
});

test("the setting needs Hindsight: no memory is refused, and so are two equal ports and a port below 1024", () => {
  assert.throws(() => composeTenant({ features: "standard" }, (t) => { t.memory = { loopbackPorts: loopback }; withoutMemory(t); }), /features\.memory on/);
  assert.throws(() => composeTenant({ features: "standard" }, (t) => { t.memory = { loopbackPorts: { api: 8888, ui: 8888 } }; }), /two ports/);
  assert.throws(() => composeTenant({ features: "standard" }, (t) => { t.memory = { loopbackPorts: { api: 80, ui: 9999 } }; }));
  assert.throws(() => composeTenant({ features: "standard" }, (t) => { t.memory = { loopbackPorts: { api: 8888 } }; }));
});

function withoutMemory(t) {
  t.features.memory = false;
  t.servers = t.servers.filter((s) => !s.memory);
  for (const voice of t.voices) { voice.servers = voice.servers.filter((n) => !["hindsight", "team-memory"].includes(n)); voice.keep = {}; }
}

test("compose.yml's forwarder is the row of the table: its profile, image, address on the memory bridge, loopback-only ports, and the confinement of every other service of the install", () => {
  for (const [name, row] of Object.entries(LOOPBACK_CONTAINERS)) {
    const service = compose.services[name];
    assert.deepEqual(service.profiles, [row.profile]);
    assert.equal(service.image, `\${${row.imageVar}:-${row.image}}`);
    assert.deepEqual(service.ports, row.publishes);
    for (const p of service.ports) assert.match(p, /^127\.0\.0\.1:/, "never 0.0.0.0");
    assert.deepEqual(service.networks, { memory: { ipv4_address: row.address } });
    assert.equal(service.network_mode, undefined);
    assert.deepEqual(service.cap_drop, ["ALL"]);
    assert.ok(service.security_opt.includes("no-new-privileges:true") && service.read_only === true && service.healthcheck?.test);
    assert.ok(!(name in SERVICES), "no unit, no run-service entry");
    assert.equal(service.volumes, undefined, "it mounts nothing");
    assert.equal(service.env_file, undefined, "it holds no secret");
  }
  // It forwards to Hindsight's own address, on both of its ports.
  const hindsight = compose.services.hindsight;
  assert.equal(hindsight.networks.memory.ipv4_address, "172.30.6.10");
  assert.equal(compose.services["hindsight-loopback"].environment.FORWARD, "8888=172.30.6.10:8888,9999=172.30.6.10:9999");
});

test("the forwarder pipes bytes both ways, closes when the target goes, and refuses a forward it cannot read", async () => {
  assert.deepEqual(parseForwards("8888=172.30.6.10:8888, 9999=172.30.6.10:9999"), [{ listen: 8888, host: "172.30.6.10", port: 8888 }, { listen: 9999, host: "172.30.6.10", port: 9999 }]);
  for (const bad of ["8888", "8888=host:1", "x=1.2.3.4:5", "8888=1.2.3.4"]) assert.throws(() => parseForwards(bad), /tcp-forward/, bad);
  const echo = createServer((s) => s.on("data", (d) => s.write(`echo:${d}`)));
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  const fwd = createForward({ host: "127.0.0.1", port: echo.address().port });
  await new Promise((r) => fwd.listen(0, "127.0.0.1", r));
  const answer = await new Promise((resolve, reject) => {
    const c = connect(fwd.address().port, "127.0.0.1", () => c.write("hi"));
    c.on("data", (d) => { resolve(String(d)); c.end(); });
    c.on("error", reject);
  });
  assert.equal(answer, "echo:hi");
  fwd.close();
  echo.close();
  // A target that drops the connection closes the client's, rather than leaving it open.
  const dropper = createServer((s2) => s2.destroy());
  await new Promise((r) => dropper.listen(0, "127.0.0.1", r));
  const fwd2 = createForward({ host: "127.0.0.1", port: dropper.address().port });
  await new Promise((r) => fwd2.listen(0, "127.0.0.1", r));
  await new Promise((resolve) => { const c = connect(fwd2.address().port, "127.0.0.1"); c.on("close", resolve); c.on("error", () => {}); });
  fwd2.close();
  dropper.close();
});

test("Hindsight's control plane, the UI behind the second port, runs only when the tenant publishes it", () => {
  const read = () => "a-key-of-sufficient-length-for-the-test";
  assert.match(hindsightEnv(composeTenant({ features: "standard" }), { read }), /^HINDSIGHT_ENABLE_CP=false$/m);
  assert.match(hindsightEnv(withLoopback(), { read }), /^HINDSIGHT_ENABLE_CP=true$/m);
});
