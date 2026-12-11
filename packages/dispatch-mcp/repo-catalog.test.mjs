import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeRepo, repoCatalog } from "./repo-catalog.mjs";

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), "repo-catalog-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("the line is the repo's own overview, not the sentence that orients a reader to the file", () => {
  const dir = repo({
    "AGENTS.md": [
      "# AGENTS.md",
      "",
      "This file provides guidance to AI coding agents when working with code in this repository.",
      "",
      "## Project Overview",
      "",
      "Automation toolkit for **Acme Realty**, a regional real estate agency. Automates social media scheduling via a scheduler.",
      "",
      "## Publishing cadence",
      "",
      "Weekly.",
    ].join("\n"),
  });
  assert.equal(
    describeRepo(dir),
    "Automation toolkit for Acme Realty, a regional real estate agency. Automates social media scheduling via a scheduler.",
  );
});

test("a section that merely starts with 'What' is not the overview, and a README stands in for a missing AGENTS.md", () => {
  const dir = repo({
    "README.md": ["# agents", "", "The instructions every AI agent on the box reads.", "", "## What is in here", "", "A list of files."].join("\n"),
  });
  assert.equal(describeRepo(dir), "The instructions every AI agent on the box reads.");
});

test("a repo with no usable doc is listed with a null description, never dropped", () => {
  const empty = repo({});
  const importOnly = repo({ "CLAUDE.md": "@AGENTS.md\n" });
  assert.equal(describeRepo(empty), null);
  assert.equal(describeRepo(importOnly), null);
  const repos = new Map([
    ["zeta", { path: empty }],
    ["alpha", { path: importOnly }],
  ]);
  assert.deepEqual(repoCatalog(repos), [
    { repo: "alpha", description: null },
    { repo: "zeta", description: null },
  ]);
});

test("a long overview is cut at a word, never past the cap", () => {
  const dir = repo({ "AGENTS.md": `# X\n\n## What this is\n\n${"word ".repeat(200)}\n` });
  const line = describeRepo(dir);
  assert.ok(line.length <= 280, `${line.length}`);
  assert.ok(!line.endsWith(" "));
});

test("badges, HTML, front matter and a setext title are not the repo's description", () => {
  const dir = repo({
    "README.md": [
      "---",
      "title: x",
      "---",
      '<p align="center"><img src="logo.png"></p>',
      "",
      "[![CI](https://ci/badge.svg)](https://ci)",
      "",
      "Acme",
      "====",
      "",
      "Acme books the `list_repos` and my_repo_name jobs for **clinics**.",
    ].join("\n"),
  });
  assert.equal(describeRepo(dir), "Acme books the list_repos and my_repo_name jobs for clinics.");
});

test("'Project structure' is not the overview, the real one further down is", () => {
  const dir = repo({
    "AGENTS.md": "# A\n\n## Project structure\n\nsrc holds the code.\n\n## What this repo is\n\nA ledger for invoices.\n",
  });
  assert.equal(describeRepo(dir), "A ledger for invoices.");
});

test("a cut line says so", () => {
  const dir = repo({ "AGENTS.md": `# X\n\n## What this is\n\n${"word ".repeat(200)}\n` });
  assert.ok(describeRepo(dir).endsWith("\u2026"));
});
