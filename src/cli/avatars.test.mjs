// LOR-688: the sync uploads a voice's picture again only when the drawing of it changed, so a picture set in Settings reaches the
// picker and an unchanged one does not store a new file on every apply.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { avatarDigests, avatarsChanged } from "./lib/avatars.mjs";

function tenantDir(t, pictures) {
  const dir = mkdtempSync(join(tmpdir(), "avatars-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "build", "avatars"), { recursive: true });
  for (const [voice, bytes] of Object.entries(pictures)) writeFileSync(join(dir, "build", "avatars", `${voice}.png`), bytes);
  writeFileSync(join(dir, "build", "avatars", "chat.svg"), "<svg/>");
  return dir;
}

test("a digest is kept per voice, from the PNGs only, and is empty before the first render", (t) => {
  const dir = tenantDir(t, { chat: "one", acme: "two" });
  const digests = avatarDigests(dir);
  assert.deepEqual(Object.keys(digests), ["acme", "chat"]);
  assert.match(digests.chat, /^[0-9a-f]{64}$/);
  assert.deepEqual(avatarDigests(join(dir, "nowhere")), {});
});

test("only a picture that is different, or new, counts as changed", (t) => {
  const before = avatarDigests(tenantDir(t, { chat: "one", acme: "two" }));
  assert.equal(avatarsChanged(before, avatarDigests(tenantDir(t, { chat: "one", acme: "two" }))), false, "the same drawing, drawn again");
  assert.equal(avatarsChanged(before, avatarDigests(tenantDir(t, { chat: "one", acme: "changed" }))), true, "a voice's picture is another");
  assert.equal(avatarsChanged(before, avatarDigests(tenantDir(t, { chat: "one", acme: "two", studio: "new" }))), true, "a voice that has none uploaded yet");
  assert.equal(avatarsChanged(before, avatarDigests(tenantDir(t, { chat: "one" }))), false, "a voice taken away needs no upload");
  assert.equal(avatarsChanged({}, avatarDigests(tenantDir(t, { chat: "one" }))), true, "the first render");
});
