// LOR-539: the parts of `lib/det-stack.mjs` that decide whether the deterministic stack is
// isolated from the box and really answers from the double, checked without a daemon. What
// needs one (the boot itself) is `packages/evals/run-det.mjs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { assertDoubleWiring, doubleOverlayYaml, DOUBLE_PORT } from "./lib/det-stack.mjs";

const overlay = parseYaml(doubleOverlayYaml({ project: "assistant-det-abc", image: "assistant-librechat:tenant", aimockDir: "/pkg/aimock", doubleDir: "/repo/packages/evals/double" }));

test("the double joins the api's network namespace and publishes nothing", () => {
  const aimock = overlay.services.aimock;
  assert.equal(aimock.network_mode, "service:api");
  assert.equal(aimock.ports, undefined);
  assert.equal(aimock.container_name, "assistant-det-abc-aimock");
});

test("the double runs the launcher on the loopback port the head's env names, and mounts read-only", () => {
  const aimock = overlay.services.aimock;
  assert.deepEqual(aimock.entrypoint, ["node", "/double/serve.mjs", "--port", String(DOUBLE_PORT), "--aimock", "/aimock"]);
  assert.deepEqual(aimock.command, []);
  assert.deepEqual(aimock.volumes, ["/pkg/aimock:/aimock:ro", "/repo/packages/evals/double:/double:ro"]);
});

const wired = { services: { aimock: { network_mode: "service:api" } } };
const env = `A=1\nANTHROPIC_REVERSE_PROXY=http://127.0.0.1:${DOUBLE_PORT}\n`;

test("assertDoubleWiring accepts the namespace-sharing sidecar with the double as the model proxy", () => {
  assertDoubleWiring(wired, { envText: env });
});

test("assertDoubleWiring refuses a sidecar that publishes a port: it would be reachable off the box", () => {
  assert.throws(() => assertDoubleWiring({ services: { aimock: { network_mode: "service:api", ports: [{ published: 4410 }] } } }, { envText: env }), /publishes ports/);
});

test("assertDoubleWiring refuses a sidecar on its own network: the head could not reach it on loopback", () => {
  assert.throws(() => assertDoubleWiring({ services: { aimock: {} } }, { envText: env }), /expected service:api/);
});

test("assertDoubleWiring refuses an env whose model proxy is anything but the double", () => {
  // A gateway address here would send a scripted turn to a real model on a real subscription.
  assert.throws(() => assertDoubleWiring(wired, { envText: "ANTHROPIC_REVERSE_PROXY=http://172.24.0.1:4000\n" }), /a turn would leave the box/);
  assert.throws(() => assertDoubleWiring(wired, { envText: "A=1\n" }), /a turn would leave the box/);
});
