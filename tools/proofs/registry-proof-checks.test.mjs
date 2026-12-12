import { test } from "node:test";
import assert from "node:assert/strict";
import { imagesFound, leaks, notPulledFromRegistry, registryCredentials, registryHost } from "./registry-proof-checks.mjs";

const sha = (c) => `sha256:${c.repeat(64)}`;

test("the proof refuses to run without the login a person gives install.sh, and names the variable, not a value", () => {
  const env = { ASSISTANT_REGISTRY_USER: "someone", ASSISTANT_REGISTRY_TOKEN: `tok-${"x".repeat(12)}` };
  assert.deepEqual(registryCredentials(env), { user: "someone", token: env.ASSISTANT_REGISTRY_TOKEN });
  assert.throws(() => registryCredentials({ ...env, ASSISTANT_REGISTRY_TOKEN: "" }), (e) => /ASSISTANT_REGISTRY_TOKEN is not set/.test(e.message) && !e.message.includes(env.ASSISTANT_REGISTRY_TOKEN));
  assert.throws(() => registryCredentials({ ASSISTANT_REGISTRY_TOKEN: "x".repeat(12) }), /ASSISTANT_REGISTRY_USER is not set/);
});

test("a registry prefix loses its scheme and trailing slashes, and an empty one is refused", () => {
  assert.equal(registryHost("https://ghcr.io/owner//"), "ghcr.io/owner");
  assert.throws(() => registryHost("/"), /registry prefix is needed/);
});

test("a host with any image in it is not empty", () => {
  assert.deepEqual(imagesFound("\n"), []);
  assert.deepEqual(imagesFound("assistant-services:latest\n\nnode:24\n"), ["assistant-services:latest", "node:24"]);
});

test("an image of the release that the engine did not get from the registry is named", () => {
  const services = `ghcr.io/o/assistant-services@${sha("a")}`;
  const worker = `ghcr.io/o/assistant-worker@${sha("b")}`;
  const head = `ghcr.io/o/librechat@${sha("c")}`;
  const held = { [services]: [services], [worker]: [], [head]: [`ghcr.io/o/librechat@${sha("d")}`] };
  assert.deepEqual(notPulledFromRegistry([services, worker, head], held), [worker, head]);
  assert.deepEqual(notPulledFromRegistry([services, worker], { ...held, [worker]: [worker] }), []);
  assert.deepEqual(notPulledFromRegistry([services], {}), [services], "an image the engine does not hold at all was not pulled");
});

test("a token in the log is found, and a short value is not mistaken for one", () => {
  const token = `tok-${"y".repeat(16)}`;
  assert.equal(leaks(`pulling ... ${token} ...`, token), true);
  assert.equal(leaks("pulling ...", token), false);
  assert.equal(leaks("anything at all", "abc"), false);
});
