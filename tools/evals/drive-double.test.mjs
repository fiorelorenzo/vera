// The `drive` double of the deterministic tier answers what the Drive reads of the pinned server answer over the invented archive, and the scenario that drives it
// scripts the calls `drive-double.mjs` names: if the fake, the archive or a call changes, the scenario is regenerated (`double/aimock.json`) rather than left saying something
// no server would say.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANNA, ARCHIVE } from "./drive-archive.fixture.mjs";
import { DRIVE_DOUBLE, DRIVE_DOUBLE_LINKS } from "./drive-double.mjs";
import { createDriveFake, textLayerOf } from "./drive-fake.mjs";
import { createDriveTools } from "./drive-tools.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
let fake, tools, linking;
before(async () => {
  fake = createDriveFake(ARCHIVE);
  const baseUrl = await fake.start();
  tools = createDriveTools({ baseUrl, email: ANNA });
  linking = createDriveTools({ baseUrl, email: ANNA, ...DRIVE_DOUBLE_LINKS });
});
after(() => fake.stop());

test("the drive double answers what the Drive reads answer for the scripted calls", async () => {
  const results = Object.fromEntries(read("./double/aimock.json").mcp.servers.drive.tools.map((t) => [t.name, t.result]));
  assert.equal(results.search_drive_files, await tools.search_drive_files(DRIVE_DOUBLE.search));
  assert.equal(results.get_drive_file_content, await tools.get_drive_file_content(DRIVE_DOUBLE.read));
  assert.equal(results.get_drive_file_download_url, await linking.get_drive_file_download_url(DRIVE_DOUBLE.download));
});

test("the download link is on the public origin the drive server declares, and the double serves the archive's own scan under that id", () => {
  const config = read("./double/aimock.json");
  const link = /Download URL: (\S+)/.exec(config.mcp.servers.drive.tools.find((t) => t.name === "get_drive_file_download_url").result)[1];
  const tenant = readFileSync(new URL("./double/tenant.det.yaml", import.meta.url), "utf8");
  const origin = /^    fileLinkOrigin: (\S+)$/m.exec(tenant)[1];
  assert.equal(new URL(link).origin, origin);
  assert.match(tenant, /^domain: double\.invalid$/m);
  const id = new URL(link).pathname.replace("/attachments/", "");
  assert.deepEqual(Object.keys(config.attachments), [id]);
  const scan = ARCHIVE.files.find((f) => f.id === DRIVE_DOUBLE.download.file_id);
  assert.equal(readFileSync(new URL(`./double/${config.attachments[id].file}`, import.meta.url)).equals(scan.bytes), true, "double/files/borea-scan.pdf is the archive's scan0042.pdf");
  assert.equal(textLayerOf(scan.bytes), null, "a scan has no text layer");
  assert.equal(config.attachments[id].name, scan.name);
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

test("the scan scenario and its fixture script the download of the archive's scan", () => {
  const calls = read("./double/fixtures/drive-scan.json").fixtures.flatMap((f) => f.response.toolCalls ?? []);
  assert.deepEqual(calls.map((c) => [c.name, c.arguments]), [["get_drive_file_download_url_mcp_drive", DRIVE_DOUBLE.download]]);
  assert.deepEqual(read("./scenarios-det/drive-scan-download.json").expect.mcpCalls, [{ server: "drive", tool: "get_drive_file_download_url", arguments: DRIVE_DOUBLE.download }]);
});
