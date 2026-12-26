#!/usr/bin/env node
// On a pull request: when a string a person reads is added or changed, or a settings field is new, and no page of the guide
// (`docs/use`, `docs/administer`) is, fail and say so (`ci.yml`, job `check`). The way out is a line in the pull request's body
// or in one of its commits, `Docs: none, <reason>`. A merge from upstream is not held: a release taken in rewrites
// `deploy/fork/upstream.json`, and a picked commit says `(cherry picked from upstream commit <sha>)` (`deploy/fork/sync.mjs`).
// Node's own modules, so it runs before any install.
//
//   node deploy/ci/docs-reminder.mjs <base ref>
//
// With `GITHUB_TOKEN` and `GITHUB_EVENT_PATH` it reads the body from the API, so a re-run sees an edited one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The words a person reads: the values of the head's English and Italian catalogues. */
const CATALOGUE = /^apps\/librechat\/client\/src\/locales\/(en|it)\/translation\.json$/;
/** The fields of a tenant file as a settings screen names them. */
const FIELDS = "src/tenant/tenant-fields.mjs";
const PAGE = /^docs\/(use|administer)\/.+\.md$/;
/** A technical reference in one of the two doors is no page of the guide (`docs-check.mjs`). */
const REFERENCE = /^<!-- reference:/;
/** The way out, with a reason after it, on a line of its own or in a list. */
export const NONE = /^[ \t]*(?:[-*+][ \t]+)?Docs:[ \t]*none[ \t]*[,:;-][ \t]*\S/im;
const UPSTREAM_RECORD = "deploy/fork/upstream.json";
const PICKED = /^\(cherry picked from upstream commit [0-9a-f]{40}\)$/m;

/** The keys of a catalogue that are new or read differently. A key taken away is not words a person has to learn. */
export function changedKeys(before, after) {
  const old = JSON.parse(before || "{}");
  return Object.entries(JSON.parse(after || "{}"))
    .filter(([key, value]) => old[key] !== value)
    .map(([key]) => key);
}

/** The fields the table of `tenant-fields.mjs` names: a changed label or help of one is no new field. */
const fieldsOf = (source) => new Set([...source.slice(source.indexOf("export const FIELDS = {")).matchAll(/^ {2}"?([\w.*[\]-]+)"?: f\(/gm)].map(([, name]) => name));

/** Whether the pull request takes upstream's code in: its release record changed, or every commit of its own is a pick. */
export const fromUpstream = (changed, messages) => changed.includes(UPSTREAM_RECORD) || (messages.length > 0 && messages.every((message) => PICKED.test(message)));

/**
 * What a person sees that `changed` adds or words differently, as `file: what`, or nothing when a page of the guide changed
 * with it. `read(file)` answers `{ before, after }`, empty where the file is not.
 */
export function missingPage(changed, read) {
  const isGuidePage = (file) => {
    if (!PAGE.test(file)) return false;
    const { before, after } = read(file);
    return !REFERENCE.test(after || before);
  };
  if (changed.some(isGuidePage)) return [];
  return changed.flatMap((file) => {
    if (!CATALOGUE.test(file) && file !== FIELDS) return [];
    const { before, after } = read(file);
    if (CATALOGUE.test(file)) return changedKeys(before, after).map((key) => `${file}: ${key}`);
    const known = fieldsOf(before);
    return [...fieldsOf(after)].filter((name) => !known.has(name)).map((name) => `${file}: ${name}`);
  });
}

/** The pull request's body: from the API, else from the event that started the run. */
async function body() {
  const { GITHUB_EVENT_PATH: event, GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_API_URL: api = "https://api.github.com" } = process.env;
  if (!event) return "";
  const pr = JSON.parse(readFileSync(event, "utf8")).pull_request;
  if (!pr) return "";
  if (!token) return pr.body ?? "";
  const answer = await fetch(`${api}/repos/${repository}/pulls/${pr.number}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
  return answer.ok ? ((await answer.json()).body ?? "") : (pr.body ?? "");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const base = process.argv[2];
  if (!base) throw new Error("usage: docs-reminder.mjs <base ref>");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  const changed = git("diff", "--name-only", "-z", `${base}...HEAD`).split("\0").filter(Boolean);
  const from = git("merge-base", base, "HEAD").trim();
  const show = (rev, file) => {
    try {
      return git("show", `${rev}:${file}`);
    } catch {
      return "";
    }
  };
  const messages = git("log", "--no-merges", "--format=%B%x00", `${base}..HEAD`).split("\0").map((message) => message.trim()).filter(Boolean);
  const seen = fromUpstream(changed, messages) ? [] : missingPage(changed, (file) => ({ before: show(from, file), after: show("HEAD", file) }));
  if (seen.length && !messages.some((message) => NONE.test(message)) && !NONE.test(await body())) {
    const more = seen.length > 5 ? ` and ${seen.length - 5} more` : "";
    console.log(
      `::error title=No page changed::A person sees new or changed words or a new setting (${seen.slice(0, 5).join("; ")}${more}) and no page under docs/use or docs/administer changed. ` +
        "Change the page that says what they do or read, in both languages, or write a line `Docs: none, <reason>` in the pull request's body or in a commit message.",
    );
    process.exitCode = 1;
  }
}
