// The host preflight of `veractl install`: what a host of a given size, architecture and reach is told, and that it is only ever told.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerDiskNeedGiB, judgeHost, memoryNeedGiB, probeReach, reachTargets, readHostFacts, runPreflight } from "./preflight.mjs";
import { presetFeatures } from "./scaffold.mjs";

const GIB = 2 ** 30;
const standard = presetFeatures("standard");
const minimal = presetFeatures("minimal");
const roomy = { docker: "29.5.3", arch: "x86_64", memoryBytes: 32 * GIB, cpus: 8, rootFreeBytes: 100 * GIB, dockerFreeBytes: 100 * GIB };
const judge = (features, facts) => judgeHost({ features, facts: { ...roomy, ...facts }, root: "/srv/vera" });

test("a 2 GB host with the standard preset is warned, and told how to run with less", () => {
  const warnings = judge(standard, { memoryBytes: 1.9 * GIB });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1\.9 GiB of memory/);
  assert.match(warnings[0], /memory \(Hindsight\).*about 8 GiB/);
  assert.match(warnings[0], /--no-memory/);
});

test("the sizes the install page names fit: 8 GB with memory, 4 GB without, as the hosts report them", () => {
  assert.equal(memoryNeedGiB(standard), 8);
  assert.equal(memoryNeedGiB(minimal), 4);
  assert.equal(memoryNeedGiB(presetFeatures("full")), 12);
  assert.deepEqual(judge(standard, { memoryBytes: 7.6 * GIB }), [], "an 8 GiB instance reports about 7.6");
  assert.deepEqual(judge({ ...standard, memory: false }, { memoryBytes: 3.8 * GIB }), []);
  assert.equal(judge(minimal, { memoryBytes: 2 * GIB }).length, 1);
});

test("a roomy host of a published architecture earns no warning, and an unpublished one is named", () => {
  for (const arch of ["x86_64", "aarch64", "arm64", "amd64"]) assert.deepEqual(judge(presetFeatures("full"), { arch }), [], arch);
  const [riscv] = judge(standard, { arch: "riscv64" });
  assert.match(riscv, /riscv64.*amd64 and arm64 only/);
});

test("disk is judged where Docker keeps its images and under the root, each against its own need, and an unread fact is no warning", () => {
  assert.ok(dockerDiskNeedGiB(standard) > dockerDiskNeedGiB(minimal));
  const docker = judge(standard, { dockerFreeBytes: 6 * GIB });
  assert.equal(docker.length, 1);
  assert.match(docker[0], /6\.0 GiB is free where Docker keeps its images/);
  const root = judge(minimal, { rootFreeBytes: 1 * GIB });
  assert.match(root[0], /1\.0 GiB is free under \/srv\/vera.*--root/);
  assert.deepEqual(judge(minimal, { docker: "26.1.5+dfsg1" }), [], "no browser, nothing to say of its network");
  assert.match(judge({ ...minimal, browser: true }, { docker: "26.1.5+dfsg1" })[0], /Docker 26\.1\.5\+dfsg1, and only 28 and later can keep this host off a browser's network/);
  assert.deepEqual(judge(standard, { docker: null, arch: null, memoryBytes: null, rootFreeBytes: null, dockerFreeBytes: null }), []);
});

test("the places the install calls out to follow the features and the providers, one entry per host", () => {
  const targets = reachTargets({
    registry: "ghcr.io/owner",
    headImage: "ghcr.io/owner/vera-librechat:1",
    providers: [{ id: "a", kind: "anthropic" }, { id: "b", kind: "bedrock", region: "eu-west-1" }, { id: "c", kind: "openai-compatible", baseURL: "https://llm.example.test/v1", label: "Local" }, { id: "d", kind: "subscription" }],
    features: standard,
  });
  assert.deepEqual(targets.map((t) => t.host), ["ghcr.io", "api.anthropic.com", "bedrock-runtime.eu-west-1.amazonaws.com", "llm.example.test", "huggingface.co"]);
  assert.match(targets[0].needed, /every later update.*; the head's base image/, "the registry and the head's image share a host and both reasons are kept");
  assert.match(targets.at(-1).needed, /embedding model/);
  assert.ok(!reachTargets({ providers: [], features: { ...standard, memory: false } }).some((t) => t.host === "huggingface.co"), "no memory, no embedding model to download");
});

test("a local registry, and a machine with no registry at all, are not asked over TLS", () => {
  assert.deepEqual(reachTargets({ registry: "localhost:5000/team", headImage: "127.0.0.1:5000/vera-librechat:1", providers: [], features: minimal }), []);
  assert.deepEqual(reachTargets({ headImage: "vera-librechat:local", providers: [], features: minimal }), [], "a bare image name is a build or a docker load");
  assert.deepEqual(reachTargets({ headImage: "library/vera-librechat:1", providers: [], features: minimal }).map((t) => t.host), ["registry-1.docker.io"]);
});

test("any answer is reached, a refusal included; an error is named by its cause", async () => {
  const io = {
    fetch: async (url) => {
      if (url.includes("refuses")) return { ok: false, status: 401 };
      if (url.includes("dns")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
      throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
    },
  };
  const result = await probeReach(io, ["refuses", "dns", "slow"].map((h) => ({ host: `${h}.example.test`, url: `https://${h}.example.test/`, needed: "x" })));
  assert.deepEqual(result.map((r) => r.error), [null, "ENOTFOUND", "TimeoutError"]);
});

test("the host's facts come from the engine, the root's filesystem and the installer script's own reading, and what cannot be read is null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "preflight-"));
  try {
    const engine = { exec: async () => ({ code: 0, stdout: JSON.stringify({ Architecture: "aarch64", MemTotal: 8 * GIB, NCPU: 2 }), stderr: "" }) };
    const facts = await readHostFacts({ io: engine, root: join(dir, "not", "made", "yet"), env: { VERA_DOCKER_ROOT_FREE_KB: "1048576" } });
    assert.deepEqual([facts.arch, facts.memoryBytes, facts.cpus, facts.dockerFreeBytes], ["aarch64", 8 * GIB, 2, GIB]);
    assert.ok(facts.rootFreeBytes > 0, "a root that does not exist yet is measured where it will be made");
    const mute = await readHostFacts({ io: { exec: async () => ({ code: 0, stdout: "not json", stderr: "" }) }, root: dir, env: {} });
    assert.deepEqual([mute.arch, mute.memoryBytes, mute.cpus, mute.dockerFreeBytes], [null, null, null, null]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the preflight reports and warns, and an engine that does not answer leaves its facts out of the report", async () => {
  const lines = [];
  const io = {
    log: (l) => lines.push(l),
    exec: async () => ({ code: 0, stdout: JSON.stringify({ Architecture: "x86_64", MemTotal: 2 * GIB, NCPU: 1 }), stderr: "" }),
    fetch: async (url) => {
      if (url.includes("huggingface")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } });
      return { ok: true, status: 200 };
    },
  };
  const warnings = await runPreflight({ io, root: tmpdir(), env: {}, features: standard, registry: "ghcr.io/owner", providers: [{ id: "a", kind: "anthropic" }] });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /2\.0 GiB of memory/);
  assert.match(warnings[1], /huggingface\.co cannot be reached from this host \(ETIMEDOUT\).*embedding model/);
  assert.ok(lines.some((l) => /^preflight: this host has architecture x86_64, 1 CPUs, 2\.0 GiB memory/.test(l)));
  assert.ok(lines.some((l) => l === "preflight: reaches ghcr.io, api.anthropic.com"));
  assert.ok(lines.some((l) => /^preflight warning: .*huggingface\.co/.test(l)));
  assert.ok(lines.some((l) => /2 warnings, and the install goes on/.test(l)));

  const broken = [];
  const none = await runPreflight({ io: { log: (l) => broken.push(l), exec: async () => { throw new Error("no docker here"); }, fetch: async () => ({ ok: true }) }, root: tmpdir(), env: {}, features: minimal, providers: [] });
  assert.deepEqual(none, []);
  const seen = broken.find((l) => l.startsWith("preflight: this host has"));
  assert.match(seen, /^preflight: this host has [\d.]+ GiB free under /, "only what the filesystem said; nothing is made up for what the engine did not");
  assert.ok(!/architecture|memory/.test(seen));
});
