import { test } from "node:test";
import assert from "node:assert/strict";
import { createDocker, DockerError } from "./docker.mjs";

const failing = (stderr) => async () => {
  throw new DockerError("docker failed", { stderr });
};

test("a missing object is null however docker words it: containers, volumes and networks say different things", async () => {
  assert.equal(await createDocker({ exec: failing("Error response from daemon: network x--net not found\n") }).inspectNetwork("x--net"), null);
  assert.equal(await createDocker({ exec: failing("Error response from daemon: get v: No such volume: v\n") }).volumeLabels("v"), null);
  assert.equal(await createDocker({ exec: failing("Error: No such container: c\n") }).inspectContainer("c"), null);
  await createDocker({ exec: failing("Error: No such container: c\n") }).remove("c");
  await createDocker({ exec: failing("Error response from daemon: network n not found\n") }).removeNetwork("n");
});

test("any other docker failure is raised, never read as 'absent'", async () => {
  const docker = createDocker({ exec: failing("Cannot connect to the Docker daemon") });
  await assert.rejects(docker.inspectNetwork("n"), DockerError);
  await assert.rejects(docker.inspectContainer("c"), DockerError);
  await assert.rejects(docker.volumeLabels("v"), DockerError);
  await assert.rejects(docker.remove("c"), DockerError);
});

test("a missing image says how to build it", async () => {
  await assert.rejects(createDocker({ exec: failing("Error: No such image: img:1\n") }).imageId("img:1"), /build it with the command in deploy\/browser-container\/Dockerfile/);
});

test("run hands the bearer to docker through the environment, and only when there is one", async () => {
  const calls = [];
  const docker = createDocker({ exec: async (args, opts) => (calls.push({ args, opts }), { stdout: "id\n" }) });
  await docker.run(["run", "-d", "x"], { token: "secret-bearer" });
  await docker.run(["run", "-d", "y"]);
  assert.deepEqual(calls[0].opts, { env: { BROWSER_TOKEN: "secret-bearer" } });
  assert.ok(!calls[0].args.join(" ").includes("secret-bearer"));
  assert.deepEqual(calls[1].opts, {});
});

test("the internal network is created with --internal and our labels, and with the host kept off it where the engine can", async () => {
  const calls = [];
  const docker = createDocker({ exec: async (args) => (calls.push(args), { stdout: "" }) });
  const labels = { "com.vera.browser": "true" };
  await docker.createInternalNetwork("n--net", labels, { isolated: false });
  await docker.createInternalNetwork("n--net", labels, { isolated: true });
  assert.deepEqual(calls[0], ["network", "create", "--internal", "--label", "com.vera.browser=true", "--", "n--net"]);
  assert.deepEqual(calls[1].slice(0, 7), ["network", "create", "--internal", "--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "--opt", "com.docker.network.bridge.gateway_mode_ipv6=isolated"]);
});

test("the host is on a network that has a gateway, whichever its address family, and Docker 28 is the first that can keep it off", async () => {
  const network = (Config) => createDocker({ exec: async () => ({ stdout: JSON.stringify({ Labels: null, IPAM: { Config } }) }) }).inspectNetwork("n--net");
  assert.deepEqual(await network([{ Subnet: "192.168.96.0/20", Gateway: "192.168.96.1" }]), { labels: {}, holdsHost: true });
  assert.equal((await network([{ Subnet: "192.168.96.0/20" }, { Subnet: "fd00::/64", Gateway: "fd00::1" }])).holdsHost, true);
  assert.equal((await network([{ Subnet: "192.168.96.0/20" }])).holdsHost, false);
  for (const [version, can] of [["26.1.5+dfsg1", false], ["27.5.1", false], ["28.0.0", true], ["29.5.3", true]]) assert.equal(await createDocker({ exec: async () => ({ stdout: `${version}\n` }) }).canIsolate(), can, version);
});
