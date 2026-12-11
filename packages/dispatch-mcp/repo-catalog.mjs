// What the repos the tenant offers are, one line each (LOR-490). `dispatch_repo_task` takes a repo name the
// model already has, so a job that an existing repo already automates (a Buffer post, a blog
// article) stayed invisible to the assistant until the owner named the repo. This is the read half: the names
// the harness lists, each with the sentence its own `AGENTS.md` gives for what the repo is, never a
// description kept anywhere else that could drift from the repo.
//
// The sentence is read from the file at call time, not cached: eleven small files, and a repo whose
// `AGENTS.md` changed is described by the change on the next call. It is repo-controlled text that
// reaches the model, so it is flattened to one line, stripped of markup and clipped; the repos are
// the tenant's own, and nothing here runs or fetches anything a repo wrote.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clipReadable } from "@assistant/core/chat-strings.mjs";

// `AGENTS.md` first, as the repo's own contract says; the others only when it has no usable sentence.
const DOC_FILES = ["AGENTS.md", "CLAUDE.md", "README.md"];
// The heading under which a repo says what it is: "What this repo is", "What Canonry is, in one
// paragraph", "Project", "Project Overview", "About". Anchored, so "Project structure" and "About
// the tests" are not it.
const ABOUT_HEADING = /^(what\s+(?!is\b)\S+.*\b(is|does)\b.*|project( overview)?|overview|about( this (repo|repository|project))?|purpose)\s*:?$/i;
// Opening paragraphs that orient a reader to the file rather than describe the repo.
const ABOUT_THE_FILE = /^(this (file|document)|orientation for|guidance for|read (this|it|the)|both claude|tool-specific)/i;
const MAX_CHARS = 280;

/** Markup out, words and identifiers kept: a pair of `*`/`_` around a word is emphasis, a lone `_` in
 * `list_repos` or `*` in a glob is the name. Image badges and links reduce to their text. */
function plain(text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*])([*_])(?=\S)(.+?)(?<=\S)\1(?![\w*])/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Paragraphs of prose in `markdown`, each with the heading it sits under (null before the first). */
function paragraphs(markdown) {
  const out = [];
  let heading = null;
  let block = [];
  let fenced = false;
  const flush = () => {
    if (block.length) out.push({ heading, text: plain(block.join(" ")) });
    block = [];
  };
  const body = markdown.replace(/^\uFEFF/, "").replace(/^---\n[\s\S]*?\n---\n/, "").replace(/<!--[\s\S]*?-->/g, "");
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    // A setext title: a text line followed by `===` or `---`.
    const setext = line.trim() && /^(=+|-+)\s*$/.test(lines[i + 1] ?? "") && !/^\s*([-*+]\s|\|)/.test(line);
    if (h || setext) {
      flush();
      heading = plain(h ? h[1] : line);
      if (setext) i++;
      continue;
    }
    // Lists, tables, quotes, bare `@file` imports, rules and HTML-only lines are not a sentence about the repo.
    if (!line.trim() || /^\s*([-*+]\s|\d+[.)]\s|\||>|@|<|[-*_]{3,}\s*$)/.test(line)) {
      flush();
      continue;
    }
    block.push(line.trim());
  }
  flush();
  return out.filter((p) => /\p{L}/u.test(p.text));
}

/** As many whole sentences of `text` as fit in MAX_CHARS, never fewer than the first (clipped at a word). */
function lead(text) {
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z])/);
  let out = sentences[0];
  for (const next of sentences.slice(1)) {
    if (out.length + 1 + next.length > MAX_CHARS) break;
    out += ` ${next}`;
  }
  const clipped = clipReadable(out, MAX_CHARS);
  return clipped.length < out.length ? `${clipped}\u2026` : clipped;
}

/** The one line a repo's own docs give for what it is, or null when none of them has one. */
export function describeRepo(repoPath) {
  for (const name of DOC_FILES) {
    const file = join(repoPath, name);
    if (!existsSync(file)) continue;
    let paras;
    try {
      paras = paragraphs(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const about = paras.find((p) => p.heading && ABOUT_HEADING.test(p.heading));
    const opening = paras.find((p) => !ABOUT_THE_FILE.test(p.text));
    const chosen = about ?? opening;
    if (chosen) return lead(chosen.text);
  }
  return null;
}

/** `repos` is `listRepos()`'s Map (name -> { path }); the answer is sorted by name. */
export function repoCatalog(repos) {
  return [...repos.entries()]
    .map(([repo, { path }]) => ({ repo, description: describeRepo(path) }))
    .sort((a, b) => a.repo.localeCompare(b.repo));
}
