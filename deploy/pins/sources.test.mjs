import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createResolver, fill, NotPublished, parseImageRef } from "./sources.mjs";
import { compareVersions, newest } from "./versions.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");

/** A fetch that answers from a table of url -> body (a string, a JSON value, or a function of the request) and 404s for the rest. */
function fakeFetch(table, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {} });
    const answer = table[String(url)];
    if (answer === undefined) return new Response("not found", { status: 404 });
    const made = typeof answer === "function" ? answer(init) : answer;
    if (made instanceof Response) return made;
    return new Response(typeof made === "string" ? made : JSON.stringify(made), { status: 200 });
  };
}

const rel = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, ...extra });

test("versions compare as numbers, not as text, and a prerelease is never a candidate", () => {
  assert.ok(compareVersions("19.10.0", "19.9.9") > 0);
  assert.ok(compareVersions("158.0.8127.107", "158.0.8127.36") > 0);
  assert.equal(compareVersions("1.2", "1.2.0"), 0);
  assert.equal(newest(["0.39.0-rc1", "0.38.2", "0.37.0"]), "0.38.2");
  assert.equal(newest(["9.15.9", "10.1.0", "9.4.0"], "^9\\."), "9.15.9", "a line holds a tool to its major");
});

test("an image reference is read as a registry and a repository, Docker Hub's library included", () => {
  assert.deepEqual(parseImageRef("ghcr.io/vectorize-io/hindsight"), { host: "ghcr.io", repo: "vectorize-io/hindsight" });
  assert.deepEqual(parseImageRef("eceasy/cli-proxy-api"), { host: "docker.io", repo: "eceasy/cli-proxy-api" });
  assert.deepEqual(parseImageRef("node"), { host: "docker.io", repo: "library/node" });
  assert.throws(() => fill("{missing}", {}), /names \{missing\}/);
});

test("a GitHub release tool gives the newest published release, and the sha256 of each asset computed from its bytes", async () => {
  const table = {
    "https://api.github.com/repos/o/tool/releases?per_page=100": [rel("v2.0.0-rc1", { prerelease: true }), rel("v1.10.0"), rel("v1.9.0"), rel("v3.0.0", { draft: true })],
    "https://github.com/o/tool/releases/download/v1.10.0/tool-linux-x64": "binary-x64",
    "https://github.com/o/tool/releases/download/v1.10.0/tool-linux-arm64": "binary-arm64",
  };
  const resolve = createResolver({ fetch: fakeFetch(table), token: "t" });
  const latest = await resolve({
    id: "tool",
    source: { kind: "github-release", repo: "o/tool", tagPrefix: "v" },
    hashes: { amd64: { url: "https://github.com/o/tool/releases/download/{tag}/tool-linux-x64" }, arm64: { url: "https://github.com/o/tool/releases/download/{tag}/tool-linux-arm64" } },
  });
  assert.equal(latest.version, "1.10.0");
  assert.equal(latest.label, "1.10.0");
  assert.deepEqual(latest.values, { version: "1.10.0", amd64: sha("binary-x64"), arm64: sha("binary-arm64") });
  assert.equal(latest.evidence.length, 3);
});

test("a release whose asset is not uploaded yet is not published, which is not a failure", async () => {
  const table = { "https://api.github.com/repos/o/tool/releases?per_page=100": [rel("v1.1.0")] };
  const resolve = createResolver({ fetch: fakeFetch(table) });
  await assert.rejects(
    resolve({ id: "tool", source: { kind: "github-release", repo: "o/tool", tagPrefix: "v" }, hashes: { sha256: { url: "https://github.com/o/tool/releases/download/{tag}/x.tgz" } } }),
    NotPublished,
  );
  await assert.rejects(resolve({ id: "tool", source: { kind: "github-release", repo: "o/missing" } }), (e) => !(e instanceof NotPublished) && /404/.test(e.message), "an unknown repository is an error, not a wait");
});

test("an image's digest is the manifest digest the registry serves, asked with the token the registry hands out", async () => {
  const digest = `sha256:${"c".repeat(64)}`;
  const calls = [];
  const table = {
    "https://api.github.com/repos/o/img/releases?per_page=100": [rel("v1.4.0")],
    "https://ghcr.io/v2/o/img/manifests/1.4.0": (init) =>
      init.headers.authorization === "Bearer tok"
        ? new Response(null, { status: 200, headers: { "docker-content-digest": digest } })
        : new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:o/img:pull"' } }),
    "https://ghcr.io/token?service=ghcr.io&scope=repository%3Ao%2Fimg%3Apull": { token: "tok" },
  };
  const resolve = createResolver({ fetch: fakeFetch(table, calls) });
  const latest = await resolve({ id: "img", source: { kind: "github-release", repo: "o/img", tagPrefix: "v" }, image: { ref: "ghcr.io/o/img", tag: "{version}" } });
  assert.deepEqual(latest.values, { version: "1.4.0", digest: digest.slice(7) });
  const manifestCalls = calls.filter((c) => c.url.includes("/manifests/"));
  assert.ok(manifestCalls.every((c) => c.method === "HEAD"), "the digest is read from a HEAD, no layer is downloaded");
  assert.match(manifestCalls[0].headers.accept, /manifest\.list\.v2\+json/, "the manifest list is asked for, so the digest is the multi-arch one");

  const notYet = createResolver({ fetch: fakeFetch({ "https://api.github.com/repos/o/img/releases?per_page=100": [rel("v1.5.0")] }) });
  await assert.rejects(notYet({ id: "img", source: { kind: "github-release", repo: "o/img", tagPrefix: "v" }, image: { ref: "ghcr.io/o/img", tag: "{version}" } }), NotPublished);
});

test("a floating tag is a pin by digest alone: its label is the start of the digest", async () => {
  const digest = "d".repeat(64);
  const table = { "https://registry-1.docker.io/v2/library/node/manifests/24-trixie-slim": new Response(null, { status: 200, headers: { "docker-content-digest": `sha256:${digest}` } }) };
  const latest = await createResolver({ fetch: fakeFetch(table) })({ id: "node", source: { kind: "floating-tag" }, image: { ref: "node", tag: "24-trixie-slim" } });
  assert.equal(latest.version, null);
  assert.equal(latest.label, `sha256:${digest.slice(0, 12)}`);
  assert.deepEqual(latest.values, { digest });
});

test("a tag source gives the commit of the newest tag, whole and short", async () => {
  const c = (n) => `${n}`.repeat(40);
  const table = { "https://api.github.com/repos/o/t/tags?per_page=100&page=1": [{ name: "v3.3.9", commit: { sha: c(1) } }, { name: "v3.3.10", commit: { sha: c(2) } }, { name: "nightly", commit: { sha: c(3) } }] };
  const latest = await createResolver({ fetch: fakeFetch(table) })({ id: "t", source: { kind: "github-tag", repo: "o/t", tagPrefix: "v" } });
  assert.deepEqual(latest.values, { version: "3.3.10", commit: c(2), commit7: "2222222" });
});

test("npm gives the newest version of the line the tool is held to, with its integrity", async () => {
  const table = { "https://registry.npmjs.org/pnpm": { versions: { "9.15.9": { dist: { integrity: "sha512-nine" } }, "10.2.0": { dist: { integrity: "sha512-ten" } } } } };
  const latest = await createResolver({ fetch: fakeFetch(table) })({ id: "pnpm", source: { kind: "npm", package: "pnpm", versionPattern: "^9\\." } });
  assert.deepEqual(latest.values, { version: "9.15.9", integrity: "sha512-nine" });
  const scoped = { "https://registry.npmjs.org/@copilotkit%2Faimock": { versions: { "1.44.0": { dist: { integrity: "sha512-x" } } } } };
  assert.equal((await createResolver({ fetch: fakeFetch(scoped) })({ id: "a", source: { kind: "npm", package: "@copilotkit/aimock" } })).version, "1.44.0");
});

test("a listing page, a JSON document and Docker Hub's tag list each give their newest version", async () => {
  const table = {
    "https://dl.example/static/": '<a href="docker-29.9.1.tgz">x</a><a href="docker-29.10.1.tgz">x</a><a href="docker-29.11.0-rc1.tgz">x</a>',
    "https://versions.example/last.json": { channels: { Stable: { version: "158.0.8127.107" } } },
    "https://hub.docker.com/v2/repositories/library/mongo/tags?page_size=100&ordering=last_updated&name=8.0.": {
      results: [{ name: "8.0.21-jammy" }, { name: "8.0.21" }, { name: "8.0.20" }],
      next: "https://hub.docker.com/v2/repositories/library/mongo/tags?page=2",
    },
    "https://hub.docker.com/v2/repositories/library/mongo/tags?page=2": { results: [{ name: "8.0.9" }], next: null },
  };
  const resolve = createResolver({ fetch: fakeFetch(table) });
  assert.equal((await resolve({ id: "d", source: { kind: "url-listing", url: "https://dl.example/static/", pattern: "docker-(\\d+\\.\\d+\\.\\d+)\\.tgz" } })).version, "29.10.1");
  assert.equal((await resolve({ id: "c", source: { kind: "json", url: "https://versions.example/last.json", path: "channels.Stable.version" } })).version, "158.0.8127.107");
  assert.equal((await resolve({ id: "m", source: { kind: "dockerhub-tags", repository: "mongo", name: "8.0.", versionPattern: "^8\\.0\\." } })).version, "8.0.21");
});
