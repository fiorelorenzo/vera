#!/usr/bin/env node
// On a pull request: when a string of the interface or a settings field is added or changed and no page under `docs/use` or
// `docs/administer` is, fail and say so (`ci.yml`, job `check`). The way out is a line in the pull request's body or in one of
// its commits, `Docs: none, <reason>`. Node's own modules, so it runs before any install.
//
//   node deploy/ci/docs-reminder.mjs <base ref>
//
// With `GITHUB_TOKEN` and `GITHUB_EVENT_PATH` it reads the body from the API, so a re-run sees an edited one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The interface's words: the head's English and Italian catalogues, and the phrases Vera posts and pushes herself. */
const CATALOGUE = /^apps\/librechat\/client\/src\/locales\/(en|it)\/translation\.json$/;
const PHRASES = "src/render/chat-strings.mjs";
/** The fields of a tenant file as a settings screen names them. */
const FIELDS = "src/tenant/tenant-fields.mjs";
const PAGE = /^docs\/(use|administer)\/.+\.md$/;
/** The way out, with a reason after it. */
export const NONE = /^\s*Docs:[ \t]*none[ \t]*[,:;-][ \t]*\S/im;

/** The keys of a catalogue that are new or read differently. A key taken away is not words a person has to learn. */
export function changedKeys(before, after) {
  const old = JSON.parse(before || "{}");
  return Object.entries(JSON.parse(after || "{}"))
    .filter(([key, value]) => old[key] !== value)
    .map(([key]) => key);
}

/** The lines a diff adds that hold words: a quoted string outside a comment. */
export const addedWords = (diff) => diff.split("\n").filter((line) => /^\+(?!\+\+)(?!\s*(\/\/|\/?\*))/.test(line) && /(["'`])[^"'`]*[A-Za-zÀ-ÿ]{2}/.test(line));

/**
 * What a person sees that `changed` adds or words differently, as `file: what`, or nothing when a page of the guide changed
 * with it. `read(file)` answers `{ before, after }`, `diff(file)` the file's diff.
 */
export function missingPage(changed, { read, diff }) {
  if (changed.some((file) => PAGE.test(file))) return [];
  return changed.flatMap((file) => {
    if (CATALOGUE.test(file)) {
      const { before, after } = read(file);
      return changedKeys(before, after).map((key) => `${file}: ${key}`);
    }
    if (file === PHRASES || file === FIELDS) return addedWords(diff(file)).length ? [file] : [];
    return [];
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
  const seen = missingPage(changed, {
    read: (file) => ({ before: show(from, file), after: show("HEAD", file) }),
    diff: (file) => git("diff", "-U0", `${base}...HEAD`, "--", file),
  });
  if (seen.length && !NONE.test(await body()) && !NONE.test(git("log", "--format=%B", `${base}..HEAD`))) {
    const more = seen.length > 5 ? ` and ${seen.length - 5} more` : "";
    console.log(
      `::error title=No page changed::A person sees new or changed words (${seen.slice(0, 5).join("; ")}${more}) and no page under docs/use or docs/administer changed. ` +
        "Change the page that says what they do or read, in both languages, or write a line `Docs: none, <reason>` in the pull request's body or in a commit message.",
    );
    process.exitCode = 1;
  }
}
