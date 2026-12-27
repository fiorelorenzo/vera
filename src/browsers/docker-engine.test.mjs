// The network of a browser on a real engine: the host holds no address on it. What a container does with that is `deploy/install/browser-isolation-proof.sh`'s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { createDocker } from "./docker.mjs";
import { needs } from "../../deploy/test-sandbox/prerequisites.mjs";

const engine = () => {
  try {
    return Number.parseInt(execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), 10) >= 28;
  } catch {
    return false;
  }
};

test("a browser's network leaves the host with no address on it, which a plain internal one gives it", { skip: needs("a Docker engine 28 or later", engine) }, async () => {
  const docker = createDocker();
  const made = [];
  const network = async (isolated) => {
    const name = `vera-test-${randomBytes(4).toString("hex")}--net`;
    made.push(name);
    await docker.createInternalNetwork(name, {}, { isolated });
    // Docker puts the host on the first address of the subnet: only a host that holds it can listen there.
    const subnet = execFileSync("docker", ["network", "inspect", "--format", "{{(index .IPAM.Config 0).Subnet}}", name], { encoding: "utf8" });
    const server = createServer();
    const listens = await new Promise((resolve) => server.once("error", (err) => resolve(err.code)).listen(0, subnet.replace(/\d+\/\d+\s*$/, "1"), () => resolve(true)));
    server.close();
    return { holdsHost: (await docker.inspectNetwork(name)).holdsHost, listens };
  };
  try {
    assert.deepEqual(await network(false), { holdsHost: true, listens: true }, "control");
    assert.deepEqual(await network(true), { holdsHost: false, listens: "EADDRNOTAVAIL" });
  } finally {
    for (const name of made) await docker.removeNetwork(name);
  }
});
