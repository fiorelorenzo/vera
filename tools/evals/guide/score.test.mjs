import assert from "node:assert/strict";
import { test } from "node:test";
import { pageOf, score } from "./score.mjs";

test("a reference file is the page of its reader, and nothing else is a page", () => {
  assert.equal(pageOf("skills/how-vera-works/references/it-memory.md"), "use/memory");
  assert.equal(pageOf("skills/administering-vera/references/en-people-and-roles.md"), "administer/people-and-roles");
  assert.equal(pageOf("skills/how-vera-works/SKILL.md"), null);
});

test("right means the page was opened and named, whatever the case of the name", () => {
  const asked = { expected: "use/memory", title: "Memory" };
  assert.deepEqual(score({ ...asked, opened: ["use/memory"], answer: 'From the guide page "memory".' }), { opened: true, named: true });
  assert.deepEqual(score({ ...asked, opened: [], answer: "Your memory stays." }), { opened: false, named: false });
});
