// LOR-766: what the head's image carries of the product's own tree. A shim that is missing from the staged copy, or one that imports outside it, kills every browser mount at start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageBrowserGuard, stageConnect, stageMcpPackages, stageStdioPackages } from "./stage.mjs";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "overlay-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the staged browser guard is the shim, the hook and the HTTP client without a single test or fixture, and the shim starts from it alone", (t) => {
  const dir = stageBrowserGuard(scratch(t));
  const files = readdirSync(dir);
  for (const needed of ["mcp-shim.mjs", "mcp-http-client.mjs", "chat-approval-hook.mjs", "package.json"]) assert.ok(files.includes(needed), needed);
  assert.deepEqual(files.filter((f) => /\.(test|fixture)\.mjs$/.test(f)), []);
  const r = spawnSync(process.execPath, [join(dir, "mcp-shim.mjs"), "--page-frames", "--", process.execPath, "-e", "0"], { encoding: "utf8", timeout: 20_000, input: "" });
  assert.doesNotMatch(r.stderr, /ERR_MODULE_NOT_FOUND|Cannot find (package|module)/, r.stderr);
});

test("staging again replaces the copy: a file the product dropped does not stay in the image", (t) => {
  const root = scratch(t);
  const dir = stageBrowserGuard(root);
  writeFileSync(join(dir, "stale.mjs"), "export {};\n");
  stageBrowserGuard(root);
  assert.ok(!existsSync(join(dir, "stale.mjs")));
});

test("the MCP packages the image installs are pinned by a lockfile that holds the database connector at one version", (t) => {
  const context = scratch(t);
  stageMcpPackages(context);
  const lock = JSON.parse(readFileSync(join(context, "mcp", "package-lock.json"), "utf8"));
  assert.equal(JSON.parse(readFileSync(join(context, "mcp", "package.json"), "utf8")).dependencies["@bytebase/dbhub"], "1.4.0", "an exact version, not a range");
  assert.equal(lock.packages["node_modules/@bytebase/dbhub"].version, "1.4.0");
  assert.match(lock.packages["node_modules/@bytebase/dbhub"].integrity, /^sha512-/);
});

test("the image carries the launcher of the PostgreSQL connector and the connection module it imports, beside the pinned packages (LOR-834)", (t) => {
  const context = scratch(t);
  stageMcpPackages(context);
  const files = readdirSync(join(context, "mcp"));
  for (const needed of ["postgres-launch.mjs", "postgres-connection.mjs"]) assert.ok(files.includes(needed), needed);
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /COPY --chown=node:node mcp\/postgres-connection\.mjs mcp\/postgres-launch\.mjs \/app\/mcp\//);
  // The launcher imports the one module staged beside it and nothing else of the product's tree.
  const imports = [...readFileSync(join(context, "mcp", "postgres-launch.mjs"), "utf8").matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(imports, ["./postgres-connection.mjs"]);
});

test("the image carries the client a machine downloads to connect, the installer and the client and nothing else of its package (LOR-923)", (t) => {
  const root = scratch(t);
  const dir = stageConnect(root);
  assert.deepEqual(readdirSync(dir).sort(), ["connect.sh", "vera.mjs"]);
  writeFileSync(join(dir, "stale.mjs"), "export {};\n");
  stageConnect(root);
  assert.deepEqual(readdirSync(dir).sort(), ["connect.sh", "vera.mjs"], "staging again replaces the copy");
  assert.match(readFileSync(new URL("./Dockerfile", import.meta.url), "utf8"), /COPY --chown=node:node build\/connect\/ \/app\/connect\//);
  // The client is one file with nothing of the product's tree to import.
  assert.deepEqual([...readFileSync(join(dir, "vera.mjs"), "utf8").matchAll(/from "(\.[^"]+)"/g)].map((m) => m[1]), []);
});

// LOR-1161: the head's image fetches the packages a tenant's `npx` servers run, once, while it is built: the next head an update starts beside the running one (and the sync through it)
// used to download the same unpinned package into one cache at the same moment and failed with `ERR_MODULE_NOT_FOUND`.
test("the image is given the packages the tenant's npx servers run, and nothing when it has none (LOR-1161)", (t) => {
  const root = scratch(t);
  const stdio = (command, args) => ({ transport: { kind: "stdio", command, args } });
  const file = stageStdioPackages(root, { servers: [stdio("npx", ["-y", "mcp-discord@1.5.4"]), stdio("node", ["/app/mcp/x.mjs"])] });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [["mcp-discord@1.5.4"]]);
  stageStdioPackages(root, { servers: [stdio("node", ["/app/mcp/x.mjs"])] });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [], "staged again for a tenant with none, the old list does not stay");
});

test("the Dockerfile fetches those packages after the pinned MCP packages are installed, from files every build context has, and clears only the tarball cache (LOR-1161)", (t) => {
  const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  const copy = dockerfile.indexOf("COPY --chown=node:node mcp/warm-npx.mjs build/npx-packages.json /tmp/");
  const warm = dockerfile.indexOf("RUN node /tmp/warm-npx.mjs /tmp/npx-packages.json");
  assert.ok(dockerfile.indexOf("npm ci --omit=dev --ignore-scripts") < copy && copy < warm);
  assert.match(dockerfile.slice(warm).split("\n")[0], /&& npm cache clean --force$/);
  assert.doesNotMatch(dockerfile, /rm -rf [^\n]*\.npm/, "the npx directory under ~/.npm is what the head starts the servers from");
  const context = scratch(t);
  stageMcpPackages(context);
  assert.ok(readdirSync(join(context, "mcp")).includes("warm-npx.mjs"), "staged beside the Dockerfile when the context is not the checkout's own directory");
});
