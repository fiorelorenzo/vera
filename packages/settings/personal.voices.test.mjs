// LOR-1122: a voice that belongs to one person (`voices[].owner`) is that person's alone in Settings: another administrator is shown a stub with nothing of it, cannot change,
// remove or read it, and its history entries are the author's to read.
import test from "node:test";
import assert from "node:assert/strict";
import { ADMIN, EDITOR, makeSettings } from "./test-support.mjs";
import { foreignProblems, isForeignVoiceFile, touchesOwned, withoutPersonal } from "./personal.mjs";

const voice = (owner, extra = {}) => ({ id: "private", label: "Private", description: "mine", prompt: "prompts/voice/private.md", avatar: { kind: "initial", hue: "homebase" }, model: "claude/claude-opus-5", servers: ["memory"], ceiling: 5000, owner, ...extra });

test("another administrator is shown a stub of an owned voice, and cannot change, remove, read or undo it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const made = await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["voices"], value: voice(ADMIN.email) }], files: [{ path: "prompts/voice/private.md", content: "Secret persona.\n" }] });
  await s.jobs.idle();
  const index = (await s.settings.state(ADMIN)).config.voices.findIndex((entry) => entry.id === "private");
  assert.ok(index > 0);

  const mine = (await s.settings.state(ADMIN)).config.voices[index];
  assert.equal(mine.label, "Private", "its owner reads it whole");
  const theirs = (await s.settings.state(EDITOR)).config.voices[index];
  assert.deepEqual(theirs, { id: "private", foreign: true }, "at its place, with nothing of it");

  const refused = (promise) => assert.rejects(promise, (err) => err.status === 403 && /another person's own voice/.test(JSON.stringify([err.message, err.problems])));
  await refused(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["voices", index, "label"], value: "Mine now" }] }));
  await refused(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["voices", index, "owner"], value: EDITOR.email }] }));
  await refused(s.settings.change(EDITOR, { ops: [{ op: "unset", path: ["voices", index] }] }));
  await assert.rejects(s.settings.textFile(EDITOR, "prompts/voice/private.md"), { status: 403 });
  assert.equal((await s.settings.textFile(ADMIN, "prompts/voice/private.md")).content, "Secret persona.\n");

  const entry = (await s.settings.diff(EDITOR, made.commit ?? (await s.settings.history(EDITOR)).entries[0].id));
  assert.equal(entry.redacted, true);
  assert.equal(entry.patch, "");
});

test("the stub keeps the voices' places, and a change may only make a voice its author's own", () => {
  const config = { voices: [{ id: "chat", label: "Aria" }, voice("ann@example.com"), voice("Ben@Example.com", { id: "ben", prompt: "prompts/voice/ben.md" })] };
  assert.deepEqual(withoutPersonal(config, "ann@example.com").config.voices, [{ id: "chat", label: "Aria" }, voice("ann@example.com"), { id: "ben", foreign: true }]);
  assert.deepEqual(withoutPersonal(config, "cal@example.com").config.voices.map((entry) => entry.foreign === true), [false, true, true]);

  const after = { voices: [config.voices[0], { ...config.voices[1], label: "x" }, config.voices[2]] };
  assert.equal(foreignProblems(config, after, "ann@example.com").length, 0);
  assert.equal(foreignProblems(config, after, "cal@example.com").length, 1);
  assert.equal(foreignProblems({ voices: [] }, { voices: [voice("ben@example.com")] }, "ann@example.com").length, 1, "a voice is made for its author");
  assert.equal(foreignProblems({ voices: [] }, { voices: [voice("ann@example.com")] }, "ann@example.com").length, 0);
  assert.equal(touchesOwned(config, after), true);
  assert.equal(touchesOwned(config, { voices: [{ ...config.voices[0], label: "Ari" }, config.voices[1], config.voices[2]] }), false, "a shared voice's change stays public");
  assert.equal(isForeignVoiceFile(config, "prompts/voice/private.md", "cal@example.com"), true);
  assert.equal(isForeignVoiceFile(config, "prompts/voice/private.md", "ann@example.com"), false);
});
