// The `drive` double of the deterministic tier answers what the Drive reads of the pinned server answer over the invented archive, and the scenario that drives it
// scripts the calls `drive-double.mjs` names: if the fake, the archive or a call changes, the scenario is regenerated (`double/aimock.json`) rather than left saying something
// no server would say.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANNA, ARCHIVE } from "./drive-archive.fixture.mjs";
import { DRIVE_DOUBLE } from "./drive-double.mjs";
import { createDriveFake } from "./drive-fake.mjs";
import { createDriveTools } from "./drive-tools.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
let fake, tools;
before(async () => {
  fake = createDriveFake(ARCHIVE);
  tools = createDriveTools({ baseUrl: await fake.start(), email: ANNA });
});
after(() => fake.stop());

test("the drive double answers what the Drive reads answer for the scripted calls", async () => {
  const results = Object.fromEntries(read("./double/aimock.json").mcp.servers.drive.tools.map((t) => [t.name, t.result]));
  assert.equal(results.search_drive_files, await tools.search_drive_files(DRIVE_DOUBLE.search));
  assert.equal(results.get_drive_file_content, await tools.get_drive_file_content(DRIVE_DOUBLE.read));
});

test("the scenario and its fixture script those same two calls", () => {
  const calls = read("./double/fixtures/drive-find-contract.json").fixtures.flatMap((f) => f.response.toolCalls ?? []);
  assert.deepEqual(calls.map((c) => [c.name, c.arguments]), [
    ["search_drive_files_mcp_drive", DRIVE_DOUBLE.search],
    ["get_drive_file_content_mcp_drive", DRIVE_DOUBLE.read],
  ]);
  assert.deepEqual(read("./scenarios-det/drive-find-contract.json").expect.mcpCalls, [
    { server: "drive", tool: "search_drive_files", arguments: DRIVE_DOUBLE.search },
    { server: "drive", tool: "get_drive_file_content", arguments: DRIVE_DOUBLE.read },
  ]);
});
