// Reading a skills corpus (LOR-925): which skills are authored, vendored, deprecated or linked in, what each folder carries, and how `shared.md` splits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCorpus, splitShared } from "./import-corpus.mjs";
import { PNG, makeCorpus } from "./corpus.fixture.mjs";

async function withCorpus(fn) {
  const dir = mkdtempSync(join(tmpdir(), "skills-corpus-"));
  try {
    return await fn(dir, makeCorpus(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a corpus reads as authored skills with whole folders, vendored ones listed, deprecated and linked ones skipped", async () => {
  await withCorpus((dir, expected) => {
    const c = readCorpus(dir, { machine: "devbox", machineSkills: ["checking-box-health", "no-such-skill"] });
    assert.deepEqual(c.skills.map((s) => s.name), ["already-here", "checking-box-health", "leaking-a-token", "making-a-page", "opening-a-pull-request", "writing-the-wrong-way"]);
    assert.deepEqual(c.vendored, [{ name: "finding-skills", origin: "vendored:example-labs" }]);
    assert.deepEqual(c.skipped, [{ name: "linked-product-skill", reason: "a symlink (a product skill linked in)" }, { name: "retired-deploy-flow", reason: "deprecated" }]);
    assert.deepEqual(c.unknownMachineSkills, ["no-such-skill"]);
    const page = c.skills.find((s) => s.name === "making-a-page");
    assert.equal(page.description, "Use when a page has to be made from the person's template, and the steps are not in front of you.");
    assert.equal(page.body, "Run `scripts/check.sh`, then follow `taste-profile.md`.");
    // Only the corpus's `source` survives; version, updated, status, audit_ack and lint_allow are not read at all.
    assert.equal(page.source, "the session where the template was first made");
    assert.deepEqual(Object.keys(page).sort(), ["body", "description", "files", "left", "machines", "name", "source", "unreadable"]);
    assert.equal(page.machines, null);
    assert.deepEqual(page.files.map((f) => f.path), ["assets/logo.png", "scripts/check.sh", "scripts/lib/helper.py", "taste-profile.md", "templates/page.html"]);
    assert.deepEqual(Buffer.from(page.files[0].contentBase64, "base64"), PNG);
    assert.equal(page.files[1].content.startsWith("#!/bin/sh"), true);
    // `.html` is not one of the text kinds the lint reads, so it travels as bytes.
    assert.equal(Buffer.from(page.files[4].contentBase64, "base64").toString(), "<h1>{{title}}</h1>\n");
    // A dotfile and a symlink inside the folder are left out and said so.
    assert.deepEqual(page.left, [{ path: ".DS_Store", reason: "a dotfile" }, { path: "scripts/link.sh", reason: "a symlink" }]);
    // No origin reads as authored, and a machine skill is restricted to the machine given.
    const box = c.skills.find((s) => s.name === "checking-box-health");
    assert.deepEqual([box.machines, box.source], [["devbox"], undefined]);
    assert.equal(c.skills.find((s) => s.name === "already-here").machines, null);
    assert.deepEqual(c.rules, expected.shared);
    assert.equal(c.notes, "The box has 16 GB of RAM and no GPU.\n");
  });
});

test("machine skills name no machine without --machine, and --notes replaces devbox.md", async () => {
  await withCorpus((dir) => {
    assert.equal(readCorpus(dir, { machineSkills: ["checking-box-health"] }).skills.find((s) => s.name === "checking-box-health").machines, null);
    writeFileSync(join(dir, "mine.md"), "Another box.\n");
    assert.equal(readCorpus(dir, { notesFile: join(dir, "mine.md") }).notes, "Another box.\n");
    assert.throws(() => readCorpus(dir, { notesFile: join(dir, "absent.md") }), /does not exist/);
  });
  const empty = mkdtempSync(join(tmpdir(), "skills-corpus-"));
  try {
    assert.throws(() => readCorpus(empty), /no skills directory/);
    mkdirSync(join(empty, "skills"));
    const c = readCorpus(empty);
    assert.deepEqual([c.skills, c.vendored, c.skipped, c.rules, c.notes], [[], [], [], {}, null]);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("a skill that cannot be read is skipped with the reason, and a folder over the read cap is not read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-corpus-"));
  try {
    mkdirSync(join(dir, "skills/no-file-here"), { recursive: true });
    mkdirSync(join(dir, "skills/broken-front"), { recursive: true });
    writeFileSync(join(dir, "skills/broken-front/SKILL.md"), "no frontmatter\n");
    mkdirSync(join(dir, "skills/named-otherwise"), { recursive: true });
    writeFileSync(join(dir, "skills/named-otherwise/SKILL.md"), "---\nname: something-else\ndescription: Use when x is wrong enough.\n---\n\nbody\n");
    mkdirSync(join(dir, "skills/an-agent-skill"), { recursive: true });
    writeFileSync(join(dir, "skills/an-agent-skill/SKILL.md"), "---\nname: an-agent-skill\ndescription: Use when x is wrong enough.\nmetadata:\n  origin: learned\n---\n\nbody\n");
    mkdirSync(join(dir, "skills/huge-folder-here"), { recursive: true });
    writeFileSync(join(dir, "skills/huge-folder-here/SKILL.md"), "---\nname: huge-folder-here\ndescription: Use when x is wrong enough.\n---\n\nbody\n");
    writeFileSync(join(dir, "skills/huge-folder-here/big.bin"), Buffer.alloc(8_000_001));
    const c = readCorpus(dir);
    assert.deepEqual(c.skipped.map((s) => [s.name, s.reason.split(":")[0]]), [
      ["an-agent-skill", 'origin "learned" is neither authored nor vendored'],
      ["broken-front", "SKILL.md cannot be read"],
      ["named-otherwise", 'the frontmatter name is "something-else", not the directory\'s'],
      ["no-file-here", "no SKILL.md"],
    ]);
    const huge = c.skills.find((s) => s.name === "huge-folder-here");
    assert.match(huge.unreadable, /over 8000000 bytes/);
    assert.deepEqual(huge.files, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared.md splits at the corpus's section level into profile, writing and every other section", () => {
  assert.deepEqual(splitShared("# T\n\n## Who you are working for\nA\n\n## Writing style\nB\n\n## Rules\nC\n\n## More\nD\n"), {
    profile: "## Who you are working for\nA\n",
    writing: "## Writing style\nB\n",
    rules: "## Rules\nC\n\n## More\nD\n",
  });
  // Sections at the top level of a document with no title; matching ignores case and a trailing colon; sub-headings stay with their section.
  assert.deepEqual(splitShared("Intro line.\n\n# WHO YOU ARE WORKING FOR:\nA\n## Sub\nx\n\n# Writing Style\nB\n\n# Other\nC\n"), {
    profile: "# WHO YOU ARE WORKING FOR:\nA\n## Sub\nx\n",
    writing: "# Writing Style\nB\n",
    rules: "Intro line.\n\n# Other\nC\n",
  });
  // A heading inside a code fence is not a section; a file with no headings is all rules; a part with nothing in it is left out.
  assert.deepEqual(splitShared("# One\n```\n# not a heading\n```\n# Two\nx\n"), { rules: "# One\n```\n# not a heading\n```\n\n# Two\nx\n" });
  assert.deepEqual(splitShared("Just words.\n"), { rules: "Just words.\n" });
  assert.deepEqual(splitShared("## Who you are working for\nA\n## Writing style\nB\n"), { profile: "## Who you are working for\nA\n", writing: "## Writing style\nB\n" });
  assert.deepEqual(splitShared(""), {});
});

test("a SKILL.md that is not strict YAML is read as the coding agents read it, and those skills are listed", () => {
  const dir = mkdtempSync(join(tmpdir(), "skills-corpus-"));
  try {
    const put = (name, front) => {
      mkdirSync(join(dir, "skills", name), { recursive: true });
      writeFileSync(join(dir, "skills", name, "SKILL.md"), `---\n${front}\n---\n\nBody of ${name}.\n`);
    };
    // A `: ` inside the description, and a metadata value that opens with a backtick: the two shapes strict YAML refuses.
    put("wiring-a-server", "name: wiring-a-server\ndescription: Use when a server is wired: the sign-in is stuck at `Needs authentication`, or the callback is on `localhost`.\nmetadata:\n  version: 1.16.2\n  origin: authored\n  source: `gws-one` wired 2026-09-23: project scope only\n  status: active");
    // A description folded over two lines, a quoted one, and a vendored origin that must still be recognised.
    put("folding-a-description", "name: folding-a-description\ndescription: Use when a long description: is folded\n  over two lines.\nmetadata:\n  origin: authored");
    put("quoting-a-description", 'name: quoting-a-description\ndescription: "Use when a quoted one: reads plain."\nmetadata:\n  origin: authored\n  note: a: b');
    put("copying-from-upstream", "name: copying-from-upstream\ndescription: Helps: with copies.\nmetadata:\n  origin: vendored:acme-labs");
    put("reading-strictly", "name: reading-strictly\ndescription: Use when nothing odd is in the frontmatter.\nmetadata:\n  origin: authored");
    const c = readCorpus(dir);
    assert.deepEqual(c.lenient, ["copying-from-upstream", "folding-a-description", "quoting-a-description", "wiring-a-server"]);
    assert.deepEqual(c.vendored, [{ name: "copying-from-upstream", origin: "vendored:acme-labs" }]);
    const by = (n) => c.skills.find((s) => s.name === n);
    assert.equal(by("wiring-a-server").description, "Use when a server is wired: the sign-in is stuck at `Needs authentication`, or the callback is on `localhost`.");
    assert.equal(by("wiring-a-server").source, "`gws-one` wired 2026-09-23: project scope only");
    assert.equal(by("wiring-a-server").body, "Body of wiring-a-server.");
    assert.equal(by("folding-a-description").description, "Use when a long description: is folded over two lines.");
    assert.equal(by("quoting-a-description").description, "Use when a quoted one: reads plain.");
    assert.equal(c.skipped.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a section is the profile or the writing rules by its title's start, not only by the whole title", () => {
  assert.deepEqual(splitShared("# T\n\n## Who you are working for (the owner)\nA\n\n## Writing style for repo-facing text (PRs, issues)\nB\n\n## Rules\nC\n"), {
    profile: "## Who you are working for (the owner)\nA\n",
    writing: "## Writing style for repo-facing text (PRs, issues)\nB\n",
    rules: "## Rules\nC\n",
  });
});
