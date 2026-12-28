#!/usr/bin/env node
// The documentation held to the sources (part of `pnpm run check`). Only what is written in backticks or a fenced block
// is read as a name, and command flags are never read. It fails on:
//
//   - a relative link or `#anchor` that leads nowhere, and a section quoted after a page (`page.md`, "Section") that the
//     page does not have;
//   - a setting of `tenant.yaml` (inline `a.b.c`, or a key of a `yaml` block), a `VERA_*` or `TENANT_*` variable, a `veractl`,
//     `vera` or `pnpm run` command, a compose service or `vera-*` name, an `/api/` or `/v1/` route, or a file of this
//     repository that the sources no longer have;
//   - a pointer in the code to a page of `docs/` that has moved;
//   - a page under `docs/` that has no reader: outside the five folders, or not listed on its folder's `README.md`;
//   - a page of the guide (`docs/use`, `docs/administer`) that one language has and the other lacks (`it/<name>.md`, unless
//     the English page is a technical reference, `<!-- reference: English only -->` on its first line), or an Italian page
//     older than its English one: a commit changed the English page after the Italian page's last change, its message
//     does not say `Italian: unchanged` on a line of its own, and the English page does not read again as it did then (a
//     revert). An Italian page with changes not yet committed is being worked on and is not held.
//
// Something gone on purpose is marked `<!-- historic -->`, another program's key or file `<!-- external -->`: at the end of a line it covers that line, alone on a line the
// paragraph or fenced block below it, on a heading the whole section; links are checked on a marked line all the same.
// In code, `docs-check: external` on a line says its `docs/` path is another repository's.
//
// The facts come from the code (`collectFacts`); the checks (`checkDocs`) take them as an argument, so a test can rename
// one. Read-only.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { HOSTED_CONTAINERS, LOOPBACK_CONTAINERS, SERVICES } from "../../src/install/service-spec.mjs";
import { saysVoice } from "../../src/render/i18n-parity.mjs";
import { GUIDE_SKILLS, REFERENCE_MARK } from "../../src/services/skills/guide.mjs";
import { CAPABILITIES } from "../../src/tenant/capabilities.mjs";
import { tenantJsonSchema } from "../../src/tenant/tenant-json-schema.mjs";

export const READERS = ["use", "administer", "self-host", "operate", "develop"];

/** Markdown this check does not own: the fork (upstream's pages) and the workflow kit's copies. */
const SKIPPED = /^(apps|\.agents|\.claude|\.github\/kit)\//;
/** Pages whose mentions are held to the sources; every other markdown file only has its links checked. */
const DOC_PAGE = /^(docs\/.*|README|AGENTS|CLAUDE|CONTRIBUTING|SECURITY)\.md$/;
/** Where a path named in a page starts when it is a file of this repository. */
const ROOTS = /^(src|docs|deploy|tools|guard|connect|runner|sidecars|skills|examples|apps|\.github)\//;
/** The fork is often named from its own root. */
const FORK_ROOTS = /^(client|api|packages|e2e)\//;
const FILE_EXT = /\.(mjs|cjs|js|jsx|ts|tsx|sh|py|md|json|ya?ml|css|html|tmpl|txt|conf)$/;
/** An extension that makes `a.b` a file name, not a setting. */
const NOT_A_SETTING = /\.(mjs|cjs|js|jsx|ts|tsx|sh|py|md|json|jsonl|ya?ml|css|html|tmpl|txt|conf|env|key|sock|log|token|pat|secret|lock|toml|db|pdf|png|svg|example|com|test|dev|org|io|ai)$/;

export const repoFiles = (root) =>
  execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((file) => file && existsSync(path.join(root, file)));

const quoted = (text, pattern) => new Set([...text.matchAll(pattern)].map((m) => m[1]));

/** The tenant file's keys as a tree: `*` is a key a person chooses; `null` is a value the schema leaves open. A list's keys sit on the list. */
function schemaTree(schema = tenantJsonSchema(), into = new Map()) {
  for (const arm of [schema, ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) {
    if (arm.items) schemaTree(arm.items, into);
    for (const [key, child] of Object.entries(arm.properties ?? {})) {
      const known = into.get(key);
      into.set(key, known === null ? null : schemaTree(child, known ?? new Map()));
    }
    if (typeof arm.additionalProperties === "object") into.set("*", schemaTree(arm.additionalProperties, into.get("*") ?? new Map()));
  }
  return Object.keys(schema).every((key) => ["title", "description", "x-vera", "default"].includes(key)) ? null : into;
}

/** What the sources define, read once. An extraction that finds nothing throws: a moved table must not switch a check off. */
export function collectFacts(root) {
  const files = repoFiles(root);
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const need = (set, what) => {
    if (set.size === 0) throw new Error(`docs-check: found no ${what} in the sources; has its table moved?`);
    return set;
  };

  const args = read("src/cli/lib/args.mjs");
  const list = (name) => need(quoted(args.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`))?.[1] ?? "", /"([^"]+)"/g), name);
  const binary = read("src/cli/bin/veractl.mjs");
  const veractl = new Map(
    need(new Set([...list("COMMANDS"), ...quoted(binary, /argv\[0\] === "([a-z-]+)"/g)]), "veractl commands")
      .values()
      .map((command) => [command, null]),
  );
  veractl.set("render", list("RENDER_TARGETS"));
  veractl.set("browser", list("BROWSER_SUBCOMMANDS"));
  veractl.set("config", list("CONFIG_SUBCOMMANDS"));
  veractl.set("vault", need(quoted(read("src/cli/lib/vault.mjs"), /sub === "([a-z-]+)"/g), "vault subcommands"));
  veractl.set("auth", need(quoted(read("src/cli/lib/auth.mjs"), /veractl auth ([a-z-]+)/g), "auth subcommands"));

  const client = read("connect/vera.mjs");
  const vera = need(quoted(client.slice(client.indexOf("export async function main(")), /command === "([a-z-]+)"/g), "vera commands");
  vera.add("help");

  const compose = [];
  for (const document of parseAllDocuments(read("deploy/compose/compose.yml"), { merge: true })) compose.push(...Object.entries(document.toJS()?.services ?? {}));
  const services = need(new Set([...Object.keys(SERVICES), ...Object.keys(HOSTED_CONTAINERS), ...Object.keys(LOOPBACK_CONTAINERS), ...compose.map(([name]) => name)]), "services");

  // Every word the code itself says: env variables, `vera-*` names and route strings are looked up here. Tests and
  // prose do not count, or a renamed thing would survive in them.
  const names = new Set();
  const words = new Set();
  const pointers = [];
  const called = new Set();
  const routes = new Set();
  const mounts = new Set([""]);
  for (const file of files) {
    if (/\.md$|(^|\/)locales\/|package-lock\.json$|pnpm-lock\.yaml$|^docs\/|^deploy\/ci\/docs-/.test(file)) continue;
    if (!/\.(mjs|cjs|js|jsx|ts|tsx|sh|py|ya?ml|json|tmpl|conf|example)$|(^|\/)(Dockerfile[^/]*|Caddyfile|vera-lease|docker-credential-vera-lease|sandbox-entry)$/.test(file)) continue;
    const text = read(file);
    // Not a path below another directory (a URL, another tree's `docs/`), and not a line that says it is another repository's.
    for (const match of text.matchAll(/(?<![\w-]|[\w-]\/)(docs\/[\w/-]+\.md)\b(?:`?(?:, | \()\\?"([^"\\\n]+)\\?")?/g)) {
      const end = text.indexOf("\n", match.index);
      if (text.slice(text.lastIndexOf("\n", match.index) + 1, end === -1 ? undefined : end).includes("docs-check: external")) continue;
      pointers.push({ file, number: text.slice(0, match.index).split("\n").length, to: match[1], section: match[2] });
    }
    // A test names files and methods of its own.
    for (const [, method] of text.matchAll(/\b([A-Za-z_]\w*\.[A-Za-z_]\w*)\(/g)) called.add(method);
    for (const [name] of text.matchAll(/\b(?:VERA|TENANT)_[A-Z0-9_]*|\bvera-[a-z0-9]+(?:-[a-z0-9]+)*/g)) names.add(name);
    // A route a test calls may be one that is gone: it must answer 404.
    if (/\.(test|spec)\.[a-z]+$|(^|\/)(__tests__|e2e)\//.test(file)) continue;
    for (const [, prefix] of text.matchAll(/\.use\(\s*['"`](\/[^'"`]*)['"`]/g)) mounts.add(prefix.replace(/\/$/, ""));
    // A literal may begin with the address of whoever serves it: `${base}/v1/…`.
    for (const [, literal] of text.matchAll(/['"`](?:\$\{[^}]*\})?(\/[^'"`\s]*)/g)) routes.add(routeShape(literal));
    for (const [, word] of text.matchAll(/['"`]([A-Za-z][\w-]*)['"`]/g)) words.add(word);
    // A route matched by a regular expression: `/^\/v1\/plans\/([^/]+)$/`.
    for (const [, pattern] of text.matchAll(/\/\^((?:\\\/(?:\([^()]*(?:\([^()]*\))?[^()]*\)\??|[\w.-])*)+)/g)) routes.add(routeShape(pattern.replaceAll("\\/", "/").replace(/\([^/]*(?:\/\]\+)?\)\??/g, ":")));
  }
  return {
    files,
    settings: schemaTree(),
    capabilities: new Set(CAPABILITIES),
    veractl,
    vera,
    scripts: new Set(Object.keys(JSON.parse(read("package.json")).scripts)),
    services,
    names,
    words,
    called,
    pointers,
    routes,
    mounts,
  };
}

/** A route with every parameter as `:`, without a query or a trailing slash. */
export function routeShape(route) {
  return (
    route
      .split(/[?#]/)[0]
      .replace(/\$\{[^}]*\}|<[^>]*(?:>|$)|\{+[^}]*(?:\}+|$)|:[A-Za-z_]+\??|\*+/g, ":")
      // A segment with a parameter in it is one.
      .replace(/[^/]*:[^/]*/g, ":")
      .replace(/[.,;:]*(?<!\/:)$/, "")
      .replace(/\/$/, "") || "/"
  );
}

/** A parameter of a route the code says stands for a value only beside a word both name, and for a word the code says. */
const sameRoute = (known, said, words) => {
  const x = known.split("/");
  const y = said.split("/");
  if (x.length !== y.length) return false;
  const beside = x.some((segment, i) => segment && segment !== ":" && segment === y[i]);
  return x.every((segment, i) => segment === y[i] || y[i] === ":" || (segment === ":" && beside && words.has(y[i])));
};

/**
 * True when the code says the route, as one literal or as a router's mount plus what the router adds. A service that reads
 * its path part by part says the start of it and then each further word on its own.
 */
function routeExists(route, { routes, mounts, words }) {
  const shape = routeShape(route);
  const all = [...routes];
  const said = (part) => all.some((known) => sameRoute(known, part, words));
  if (said(shape) || all.some((known) => known.startsWith(`${shape}/`))) return true;
  const parts = shape.split("/");
  for (let i = parts.length - 1; i > 1; i--) {
    const head = parts.slice(0, i).join("/");
    if (!mounts.has(head) && !(i > 2 && said(head))) continue;
    const rest = parts.slice(i);
    if (said(`/${rest.join("/")}`) || rest.every((part) => part === ":" || words.has(part))) return true;
    // A router mounted inside a router: `/api/tenant/outside` + `/apps` + `/:/revoke`.
    for (let j = 1; j < rest.length; j++) if (said(`/${rest.slice(0, j).join("/")}`) && said(`/${rest.slice(j).join("/")}`)) return true;
  }
  return false;
}

/** The anchors of a page, as GitHub makes them. */
export function anchorsOf(text) {
  const anchors = new Set();
  const seen = new Map();
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    for (const [, id] of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(id);
    const heading = !fence && line.match(/^#{1,6}\s+(.*)$/)?.[1];
    if (!heading) continue;
    const slug = heading
      .replace(/<!--.*?-->/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\- ]/gu, "")
      .replaceAll(" ", "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
  }
  return anchors;
}

/** `historic`: gone on purpose. `external`: another program's key, file or command. */
const MARK = /<!-- (historic|external) -->/;

const plain = (heading) => heading.replace(/<!--.*?-->/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "").trim().replace(/[.:]$/, "").toLowerCase();

/** What a page can be quoted by: its headings and the bold leads of its paragraphs and lists. */
export const sectionsOf = (text) => new Set([...text.matchAll(/^(?:#{1,6}[ \t]+(.+)|(?:[-*] |\d+\. )?\*\*(.+?)\*\*)/gm)].map((m) => plain(m[1] ?? m[2])));

/** A section is quoted by its name or by how it begins: "Initiative" for "Initiative: Vera's own rounds". */
const hasSection = (sections, quoted) => {
  const name = plain(quoted);
  return sections.has(name) || [...sections].some((section) => section.startsWith(name) && !/\w/.test(section[name.length]));
};

/** A page's lines, fences' own left out, each with its fence's language (or none) and whether a mark covers it. */
function liveLines(text) {
  const out = [];
  let fence = null;
  let section = 0; // heading level of a marked section
  let block = null; // "next" | "paragraph" | "fence"
  text.split("\n").forEach((line, index) => {
    const opening = line.match(/^\s*(?:```|~~~)\s*(\w*)/);
    const heading = fence === null && line.match(/^(#{1,6})\s/)?.[1].length;
    if (heading && section && heading <= section) section = 0;
    const marked = MARK.test(line);
    let skip = section > 0;
    if (marked && heading) section = heading;
    else if (marked && fence === null && line.trim().replace(MARK, "") === "") block = "next";
    else if (block === "next" && line.trim() !== "") block = opening ? "fence" : "paragraph";
    if (block === "paragraph" && line.trim() === "") block = null;
    skip ||= marked || block === "paragraph" || block === "fence";
    if (opening) {
      if (fence === null) fence = opening[1].toLowerCase();
      else {
        fence = null;
        if (block === "fence") block = null;
      }
      return;
    }
    out.push({ line, number: index + 1, fence, marked: skip });
  });
  return out;
}

/** `a/{b,c}.mjs` is two files. */
const braces = (token) => {
  const m = token.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/);
  return m ? m[2].split(",").flatMap((part) => braces(`${m[1]}${part.trim()}${m[3]}`)) : [token];
};

/** The pages people read, where what the code calls a voice is an agent. */
const PEOPLE_PAGE = /^(docs\/(use|administer|self-host|operate)|skills)\/.*\.md$/;
export function voiceWords(page, text) {
  if (!PEOPLE_PAGE.test(page)) return [];
  return liveLines(text)
    .filter(({ line, fence }) => fence === null && saysVoice(line.replace(/`[^`]*`|\]\([^)]*\)|<(?!!-- voice -->)[^>]*>|^\| (voices|your-settings) \|/g, "")))
    .map(({ number }) => `${page}:${number}: says voice where people read agent; reword it, or, where it speaks of speech, a menu or tone, add <!-- voice --> to the line`);
}

export function checkDocs({ root, facts }) {
  const { files } = facts;
  const findings = [];
  const pages = files.filter((file) => file.endsWith(".md") && !SKIPPED.test(file));
  const known = new Set(files);
  const dirs = new Set();
  const basenames = new Set();
  for (const file of files) {
    basenames.add(path.posix.basename(file));
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) dirs.add(dir);
  }
  const texts = new Map(pages.map((page) => [page, readFileSync(path.join(root, page), "utf8")]));
  const anchors = new Map();
  const anchorsFor = (page) => {
    if (!anchors.has(page)) anchors.set(page, anchorsOf(texts.get(page) ?? readFileSync(path.join(root, page), "utf8")));
    return anchors.get(page);
  };
  const sections = new Map();
  const sectionsFor = (page) => {
    if (!sections.has(page)) sections.set(page, sectionsOf(texts.get(page) ?? readFileSync(path.join(root, page), "utf8")));
    return sections.get(page);
  };
  const ignored = new Map();
  /** A build output a page names is not in git and never was. */
  const isIgnored = (file) => {
    if (!ignored.has(file)) {
      let yes = true;
      try {
        execFileSync("git", ["check-ignore", "-q", "--", file], { cwd: root, stdio: "ignore" });
      } catch {
        yes = false;
      }
      ignored.set(file, yes);
    }
    return ignored.get(file);
  };
  const tracked = (file) => known.has(file) || dirs.has(file);
  // Asking git about an ignored path starts a process: only for what nothing else explains.
  const exists = (file) => tracked(file) || isIgnored(file) || isIgnored(`${file}/`);
  const forkTails = new Set();
  for (const file of [...known, ...dirs]) {
    if (!file.startsWith("apps/librechat/")) continue;
    for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1)) forkTails.add(file.slice(at + 1));
  }
  const inFork = (tail) => forkTails.has(tail);
  const linked = new Map();

  const settingExists = (token) => {
    let node = facts.settings;
    for (const raw of token.split(".")) {
      const key = raw.replace(/\[[^\]]*\]/g, "");
      // A key a person chooses: a record's is `*`; a list's keys sit on the list, so the placeholder adds nothing.
      if (/^(<.*>|\*|\{.*\}|…)$/.test(key)) {
        node = node.get("*") ?? node;
        continue;
      }
      const next = node.has(key) ? node.get(key) : node.get("*");
      if (next === null) return true;
      if (next === undefined) return false;
      node = next;
    }
    return true;
  };

  for (const [page, text] of texts) {
    const dir = path.posix.dirname(page);
    const full = DOC_PAGE.test(page);
    const report = (number, what) => findings.push(`${page}:${number}: ${what}`);
    const yaml = [];
    let services = false; // inside a table of services

    // A dotted name is a setting only on a page about the tenant file: elsewhere `models.list` is code.
    const tenantPage = /tenant\.yaml|tenant file/i.test(text);

    for (const { line, number, fence, marked } of liveLines(text)) {
      if (fence === null) {
        // Links.
        const prose = line.replace(/`[^`]*`/g, "`code`");
        for (const [, url] of prose.matchAll(/\]\(\s*<?([^)>\s]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
          if (/^[a-z][a-z+.-]*:/i.test(url)) continue;
          const [to, anchor] = url.split("#");
          const target = to === "" ? page : path.posix.normalize(path.posix.join(dir, to)).replace(/\/$/, "");
          if (!exists(target) && target !== ".") report(number, `dead link ${url}`);
          else {
            if (!linked.has(page)) linked.set(page, new Set());
            linked.get(page).add(target);
            if (anchor !== undefined && target.endsWith(".md") && !anchorsFor(target).has(anchor)) report(number, `dead anchor ${url}`);
          }
        }
        // `[page.md](page.md), "Section"` and `` `docs/page.md`, "Section" ``.
        for (const [, linkTo, named, quoted] of line.matchAll(/(?:\]\(([^)#\s]+\.md)\)|`([\w./-]+\.md)`)(?:, | \()"([^"]+)"/g)) {
          const to = linkTo ? path.posix.normalize(path.posix.join(dir, linkTo)) : [named, path.posix.normalize(path.posix.join(dir, named))].find((one) => known.has(one));
          if (to && known.has(to) && !hasSection(sectionsFor(to), quoted)) report(number, `${to} has no section "${quoted}"`);
        }
      }
      if (!full || marked) {
        if (fence !== null) yaml.push({ line: "", number });
        continue;
      }

      const spans = fence === null ? [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]) : [line.replace(/^\s*\$\s+/, "").trim()];

      // Variables and `vera-*` names, wherever they are written.
      for (const span of spans) {
        for (const [name] of span.matchAll(/(?<![\w-])(?:VERA|TENANT)_[A-Z0-9_]*[A-Z0-9](?![\w*<{])/g)) {
          if (!facts.names.has(name)) report(number, `nothing in the sources is named ${name}`);
        }
        // A `vera-*` name alone in code, or a container `docker` is pointed at.
        const vera = fence === null ? span.match(/^vera-[a-z0-9]+(?:-[a-z0-9]+)*$/)?.[0] : span.match(/\bdocker (?:logs|exec|restart|inspect)\b[^|;&]*?[ \t](vera-[a-z0-9-]+)/)?.[1];
        if (vera && !facts.names.has(vera)) report(number, `nothing in the sources is named ${vera}`);
        // Commands.
        for (const [, sub, word] of span.matchAll(/(?<![\w-])veractl(?:\.mjs)?[ \t]+([a-z][a-z-]*)(?:[ \t]+([a-z][a-z-]*))?/g)) {
          if (!facts.veractl.has(sub)) report(number, `veractl has no command "${sub}"`);
          else if (word && facts.veractl.get(sub) && !facts.veractl.get(sub).has(word)) report(number, `veractl ${sub} has no "${word}"`);
        }
        const client = span.match(/^vera[ \t]+([a-z][a-z-]*)(?![\w:=.-])/);
        if (client && !facts.vera.has(client[1])) report(number, `vera has no command "${client[1]}"`);
        for (const [, script] of span.matchAll(/(?<![\w-])pnpm run ([a-z][\w:-]*)/g)) {
          if (!facts.scripts.has(script) && !/\b(apps\/librechat|client|packages)\b/.test(line)) report(number, `package.json has no script "${script}"`);
        }
        // Routes.
        for (const [, route] of span.matchAll(/(?<![\w.}-])(\/(?:api|v1)\/[\w\-./:<>{}$*,]+)/g)) {
          for (const one of braces(route)) if (!routeExists(one, facts)) report(number, `no route ${one}`);
        }
      }

      // Services.
      if (fence === null) {
        for (const [, a, b] of line.matchAll(/`([a-z][a-z0-9-]*)` (?:compose )?service\b|\b[Cc]ompose service `([a-z][a-z0-9-]*)`/g)) {
          if (!facts.services.has(a ?? b)) report(number, `no compose service ${a ?? b}`);
        }
        if (/^\|\s*Service\s*\|/.test(line)) services = true;
        else if (!line.startsWith("|")) services = false;
        else if (services) {
          for (const [, name] of (line.split("|")[1] ?? "").matchAll(/`([a-z][a-z0-9-]*)`/g)) if (!facts.services.has(name)) report(number, `no compose service ${name}`);
        }
      }

      if (fence !== null) {
        if (fence === "yaml" || fence === "yml") yaml.push({ line, number });
        else yaml.push({ line: "", number });
        continue;
      }

      // Inline settings and files.
      for (const span of spans) {
        const token = span.replace(/:$/, "");
        const first = token.split(/[.[]/)[0];
        if (/^[a-z][\w-]*(\[[^\]]*\])?(\.([\w-]+|<[^>]+>|\*|\{[^}]*\}|…)(\[[^\]]*\])?)+$/i.test(token) && facts.settings.has(first) && tenantPage && !NOT_A_SETTING.test(token) && !facts.capabilities.has(token) && !facts.called.has(token)) {
          for (const one of braces(token)) if (!settingExists(one)) report(number, `tenant.yaml has no setting ${one}`);
        }
        const word = token.split(/\s/)[0].replace(/:\d+(-\d+)?$/, "").replace(/[),;]$/, "");
        if (/[<>*$…]|\.\.\./.test(word) || /^[~/]|:\/\//.test(word)) continue;
        for (const one of braces(word)) {
          const clean = one.replace(/\/$/, "");
          // `tools/list` is an MCP method: a path without an extension or a closing slash needs a third part.
          const pathLike = FILE_EXT.test(clean) || one.endsWith("/") || clean.split("/").length > 2;
          if (ROOTS.test(one) && pathLike) {
            // A package of the fork names its own `src/` from its root.
            if (!tracked(clean) && !(one.startsWith("src/") && inFork(clean)) && !exists(clean)) report(number, `no file ${one}`);
          } else if (FORK_ROOTS.test(one) && (FILE_EXT.test(clean) || one.endsWith("/"))) {
            if (!tracked(`apps/librechat/${clean}`) && !inFork(clean) && !exists(clean) && !exists(`apps/librechat/${clean}`)) report(number, `no file ${one}`);
          } else if (/^[\w.-]+\.(mjs|cjs|tsx|ts|jsx|sh)$/.test(one) && !basenames.has(one)) {
            report(number, `no file is named ${one}`);
          }
        }
      }
    }

    // Keys of a `yaml` block that is a piece of a tenant file.
    for (const found of yamlSettings(yaml, facts.settings)) {
      if (!settingExists(found.path)) report(found.number, `tenant.yaml has no setting ${found.path}`);
    }
  }

  // A comment or a message that sends a person to a page which now sits elsewhere. Only the name of a real page is
  // held to it: the code also speaks of the `docs/` of other repositories.
  const pageNames = new Set(pages.filter((page) => page.startsWith("docs/")).map((page) => path.posix.basename(page)));
  for (const { file, number, to, section } of facts.pointers) {
    if (!known.has(file)) continue;
    if (known.has(to)) {
      if (section && !hasSection(sectionsFor(to), section)) findings.push(`${file}:${number}: ${to} has no section "${section}"`);
    } else if (pageNames.has(path.posix.basename(to))) findings.push(`${file}:${number}: no page ${to}; it has moved`);
  }

  // A reader for every page.
  for (const page of pages) {
    if (!page.startsWith("docs/") || page === "docs/README.md") continue;
    const [, reader, ...rest] = page.split("/");
    if (!READERS.includes(reader) || rest.length === 0) {
      findings.push(`${page}:1: a page with no reader: move it under docs/{${READERS.join(",")}}/`);
      continue;
    }
    if (rest.join("/") === "README.md") continue;
    // The Italian pages of a door are listed on their own index, and that index on the door's.
    const italian = rest.length === 2 && rest[0] === "it" && Object.hasOwn(GUIDE_SKILLS, reader);
    const index = italian && rest[1] !== "README.md" ? `docs/${reader}/it/README.md` : `docs/${reader}/README.md`;
    if (!linked.get(index)?.has(page)) findings.push(`${page}:1: a page with no reader: list it on ${index}`);
  }
  findings.push(...languageFindings(root, known, texts));
  for (const [page, text] of texts) findings.push(...voiceWords(page, text));
  findings.push(...guidePlaceFindings(root, known, texts));
  return findings;
}

/** Where the head names the pages its "?" open. */
export const GUIDE_PLACES_FILE = "apps/librechat/client/src/components/Guide/places.ts";

/** A "?" that names a page the guide does not have, a technical reference included: it would open onto nothing. */
function guidePlaceFindings(root, known, texts) {
  if (!known.has(GUIDE_PLACES_FILE)) return [];
  const findings = [];
  for (const [index, line] of readFileSync(path.join(root, GUIDE_PLACES_FILE), "utf8").split("\n").entries()) {
    for (const [, id] of line.matchAll(/'((?:use|administer)\/[^']*)'/g)) {
      const page = `docs/${id}.md`;
      if (!known.has(page) || texts.get(page).startsWith(REFERENCE_MARK)) findings.push(`${GUIDE_PLACES_FILE}:${index + 1}: no page of the guide ${page}`);
    }
  }
  return findings;
}

/** The guide's two languages: every page in both, and no Italian page left behind by a change of its English one. */
function languageFindings(root, known, texts) {
  const findings = [];
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  /** The commit that last changed a page, or none where there is no history of it. */
  const changed = (page) => {
    try {
      return git("log", "-1", "--format=%H", "--", page).trim();
    } catch {
      return "";
    }
  };
  const shownAt = (commit, page) => {
    try {
      return git("show", `${commit}:${page}`);
    } catch {
      return null;
    }
  };
  const isAncestor = (older, newer) => {
    try {
      git("merge-base", "--is-ancestor", older, newer);
      return true;
    } catch {
      return false;
    }
  };
  for (const door of Object.keys(GUIDE_SKILLS)) {
    const english = new RegExp(`^docs/${door}/(?!README\\.md$)([^/]+\\.md)$`);
    const italian = new RegExp(`^docs/${door}/it/(?!README\\.md$)([^/]+\\.md)$`);
    for (const page of texts.keys()) {
      const twin = page.match(italian)?.[1];
      if (twin && !known.has(`docs/${door}/${twin}`)) findings.push(`${page}:1: an Italian page with no English page docs/${door}/${twin}`);
      const name = page.match(english)?.[1];
      if (!name || texts.get(page).startsWith(REFERENCE_MARK)) continue;
      const other = `docs/${door}/it/${name}`;
      if (!known.has(other)) {
        findings.push(`${page}:1: no Italian page ${other}`);
        continue;
      }
      const [en, it] = [changed(page), changed(other)];
      if (!en || !it || en === it || !isAncestor(it, en)) continue;
      if (git("status", "--porcelain", "--", other).trim() || texts.get(page) === shownAt(it, page)) continue;
      const since = git("log", "--no-merges", "--format=%B%x00", `${it}..${en}`, "--", page).split("\0").filter((message) => message.trim());
      if (since.some((message) => !/^Italian: unchanged\b/m.test(message))) {
        findings.push(`${other}:1: older than ${page}: change it with it, or say \`Italian: unchanged\` on a line of the commit that changed the English page`);
      }
    }
  }
  return findings;
}

/** The setting paths a `yaml` block names, for a block whose top keys are all keys of a tenant file. */
function* yamlSettings(lines, settings) {
  let block = [];
  const blocks = [];
  lines.forEach((entry, i) => {
    if (block.length && (entry.number !== lines[i - 1].number + 1 || !entry.line && !lines[i - 1].line)) {
      blocks.push(block);
      block = [];
    }
    block.push(entry);
  });
  if (block.length) blocks.push(block);
  for (const one of blocks) {
    const stack = [];
    const paths = [];
    let scalar = null; // indent of a `|` or `>` value, whose lines are text
    for (const { line, number } of one) {
      const m = line.match(/^(\s*)(- )?([A-Za-z][\w-]*):(\s|$)(.*)$/);
      const indent = line.length - line.trimStart().length;
      if (scalar !== null && (line.trim() === "" || indent > scalar)) continue;
      scalar = null;
      if (!m) continue;
      const depth = m[1].length + (m[2]?.length ?? 0);
      while (stack.length && stack.at(-1).depth >= depth) stack.pop();
      stack.push({ depth, key: m[3] });
      paths.push({ number, path: stack.map((s) => s.key).join(".") });
      if (/^[|>]/.test(m[5].trim())) scalar = depth;
    }
    const tops = paths.filter((p) => !p.path.includes(".")).map((p) => p.path);
    // `services:` and `jobs:` are a compose file's and a workflow's.
    if (tops.length && tops.every((key) => settings.has(key)) && !tops.includes("services")) yield* paths;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL("../..", import.meta.url)));
  if (!statSync(root).isDirectory()) throw new Error(`docs-check: ${root} is not a directory`);
  const findings = checkDocs({ root, facts: collectFacts(root) });
  for (const finding of findings) console.error(finding);
  console.log(findings.length ? `docs: ${findings.length} finding(s). Something gone on purpose is marked <!-- historic -->, another program's key, file or command <!-- external --> (docs/README.md).` : "docs: links, names and readers hold");
  process.exitCode = findings.length ? 1 : 0;
}
