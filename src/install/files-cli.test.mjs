import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFilesCommand } from "./files-cli.mjs";

/** The state of an installation whose tenant file is `tenant`. */
function installation(tenant) {
  const root = mkdtempSync(join(tmpdir(), "files-cli-"));
  const home = join(root, "admin");
  const state = join(home, ".local/state/vera/vera");
  const config = join(home, ".config/vera");
  const product = join(root, "product");
  for (const dir of [state, join(config, "tenants/vera"), join(product, "deploy/compose")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices: {}\n");
  writeFileSync(join(config, "tenants/vera/tenant.yaml"), tenant);
  writeFileSync(join(state, "compose.env"), [`VERA_HOME=${home}`, `VERA_SVC_HOME=${join(root, "home")}`, `VERA_CONFIG_HOME=${config}`, "VERA_TENANT_ID=vera", `VERA_TENANT_DIR=${join(config, "tenants/vera")}`, `VERA_CLIENTS_DIR=${join(config, "credentials")}`, `VERA_DATA=${join(root, "data")}`, `VERA_PUSH_STATE=${join(root, "push")}`, `VERA_REPO=${product}`].join("\n"));
  return root;
}

async function run(tenant, argv, stdout) {
  const root = installation(tenant);
  const lines = [];
  const calls = [];
  try {
    const code = await runFilesCommand([...argv, "--root", root], { env: {}, log: (l) => lines.push(l), exec: async (cmd, args) => (calls.push([cmd, ...args].join(" ")), { code: 0, stdout, stderr: "" }) });
    return { code, lines, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const S3 = "id: vera\nstorage: { files: { kind: s3, bucket: b, region: eu-central-1 } }\n";
const answer = (result) => `Warming up the engines...\nmoved /uploads/u/a\nVERA_RESULT ${JSON.stringify(result)}\n`;

test("files migrate runs the head's script and says what moved; --dry-run is passed on", async () => {
  const done = await run(S3, ["migrate"], answer({ moved: 50, kept: 2, failed: [] }));
  assert.equal(done.code, 0);
  assert.deepEqual(done.calls, ["docker exec vera-librechat node config/tenant-files-migrate.js"]);
  assert.ok(done.lines.includes("moved 50 files; 2 stay on the host"));
  const dry = await run(S3, ["migrate", "--dry-run"], answer({ moved: 50, kept: 2, failed: [] }));
  assert.match(dry.calls[0], / --dry-run$/);
  assert.ok(dry.lines.some((l) => l.startsWith("[dry-run] would move 50 files")));
});

test("a file that did not move, a head that does not answer and an installation with no bucket fail", async () => {
  assert.equal((await run(S3, ["migrate"], answer({ moved: 1, kept: 0, failed: [{ file_id: "x" }] }))).code, 1);
  assert.equal((await run(S3, ["migrate"], "Error: Cannot find module\n")).code, 1);
  const local = await run("id: vera\n", ["migrate"], "");
  assert.deepEqual([local.code, local.calls], [1, []]);
  assert.equal((await run(S3, ["prune"], "")).code, 2);
});
