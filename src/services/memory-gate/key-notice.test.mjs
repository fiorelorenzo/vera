// The push that says a person's own key was refused (`key-notice.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyNotice, forgetTold, toldCount, toldFile } from "./key-notice.mjs";

const PERSON = { userId: "a".repeat(24), provider: { id: "anthropic", label: "Anthropic" } };

test("a refused key is told once per provider, also after a restart, again after it has worked, and a push that fails is tried again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "key-notice-"));
  const sent = [];
  let failing = false;
  const notice = () => createKeyNotice({
    file: join(dir, "told.json"),
    tenant: () => ({ locale: { default: "it-IT" } }),
    push: async (payload, { userId }) => {
      if (failing) throw new Error("push service away");
      sent.push([userId, payload]);
    },
  });
  try {
    failing = true;
    await notice().refused({ ...PERSON, reason: "auth" });
    failing = false;
    await notice().refused({ ...PERSON, reason: "auth" });
    await notice().refused({ ...PERSON, reason: "no_credit" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], PERSON.userId);
    assert.match(sent[0][1].from, /Anthropic/);
    assert.equal(sent[0][1].path, "/settings?area=models");
    notice().works(PERSON);
    await notice().refused({ ...PERSON, reason: "no_credit" });
    assert.equal(sent.length, 2);
    assert.match(sent[1][1].text, /credito|toglila/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("erasing a person removes what they were told, and nobody else's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "key-notice-erase-"));
  const notice = createKeyNotice({ file: toldFile(dir), tenant: () => ({}), push: async () => {} });
  try {
    await notice.refused({ ...PERSON, reason: "auth" });
    await notice.refused({ userId: "b".repeat(24), provider: PERSON.provider, reason: "auth" });
    assert.equal(toldCount(dir, PERSON.userId), 1);
    assert.equal(forgetTold(dir, PERSON.userId), 1);
    assert.deepEqual([toldCount(dir, PERSON.userId), toldCount(dir, "b".repeat(24))], [0, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
