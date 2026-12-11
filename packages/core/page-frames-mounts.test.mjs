// LOR-533: a picture of each page a browser mount changes is a copy of what that voice browsed, so each profile's
// browser card can show its picture. Only a browser mount may carry the flag, and nothing else in the product reads
// it. The rule applies to tenant files outside this repo, so this reads them from the tenants root
// (`ASSISTANT_TENANTS_ROOT`, default `~/.config/assistant/tenants`) and skips when it holds none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tenantsRoot } from "./install.mjs";
import { parse } from "yaml";

const TENANTS = tenantsRoot();

test("only a browser mount carries --page-frames, as a shim flag, in any tenant file", { skip: existsSync(TENANTS) && readdirSync(TENANTS).length ? false : "no tenants root present" }, () => {
  for (const id of readdirSync(TENANTS)) {
    const file = join(TENANTS, id, "tenant.yaml");
    if (!existsSync(file)) continue;
    for (const server of parse(readFileSync(file, "utf8")).servers ?? []) {
      const args = server.transport?.args ?? [];
      if (!args.includes("--page-frames")) continue;
      assert.equal(server.transport.kind, "stdio", `${id}/${server.name}: the flag is a shim flag`);
      assert.ok(server.name === "browser" || server.name.startsWith("browser-"), `${id}/${server.name}: only a browser mount may keep pictures`);
      assert.ok(args.indexOf("--page-frames") < args.indexOf("--"), `${id}/${server.name}: after the -- it is the browser server's argument, not the shim's`);
    }
  }
});
