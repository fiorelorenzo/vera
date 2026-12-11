import { test } from "node:test";
import assert from "node:assert/strict";
import { createDocker, DockerError } from "./docker.mjs";

const failing = (stderr) => async () => {
  throw new DockerError("docker failed", { stderr });
};

test("a missing object is null however docker words it: containers, volumes and networks say different things", async () => {
  assert.equal(await createDocker({ exec: failing("Error response from daemon: network x--net not found\n") }).networkLabels("x--net"), null);
  assert.equal(await createDocker({ exec: failing("Error response from daemon: get v: No such volume: v\n") }).volumeLabels("v"), null);
  assert.equal(await createDocker({ exec: failing("Error: No such container: c\n") }).inspectContainer("c"), null);
  await createDocker({ exec: failing("Error: No such container: c\n") }).remove("c");
  await createDocker({ exec: failing("Error response from daemon: network n not found\n") }).removeNetwork("n");
});

test("any other docker failure is raised, never read as 'absent'", async () => {
  const docker = createDocker({ exec: failing("Cannot connect to the Docker daemon") });
  await assert.rejects(docker.networkLabels("n"), DockerError);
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

test("the internal network is created with --internal and our labels", async () => {
  const calls = [];
  await createDocker({ exec: async (args) => (calls.push(args), { stdout: "" }) }).createInternalNetwork("n--net", { "com.assistant.browser": "true" });
  assert.deepEqual(calls[0], ["network", "create", "--internal", "--label", "com.assistant.browser=true", "--", "n--net"]);
});
