#!/usr/bin/env node
// Renders the tenant's privacy/terms markdown into the static HTML that
// `render-librechat.mjs`'s `buildInterface` points `interface.privacyPolicy.externalUrl` and
// `interface.termsOfService.externalUrl` at. LibreChat's `privacyPolicy`/`termsOfService` are
// both a bare `externalUrl` LibreChat opens in a new tab; a `.md` file served as-is downloads
// or renders as plain text in most browsers rather than as a page, so this module exists to
// turn `tenant.legal.privacy`/`.terms` into something a browser actually displays.
//
// A tiny Markdown pass, not a Markdown implementation: the two pages this tenant author
// writes for himself use only headings, paragraphs, `**bold**` and `-` lists on purpose (see a tenant's
// `legal/*.md`), so this supports exactly that rather than pulling in a dependency for four
// constructs. Like every other renderer here, it never shells out and
// the caller (the CLI, LOR-373) decides whether the result is copied anywhere a server reads.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { chatStrings } from "./chat-strings.mjs";
import { CLIENT_LOCALES, CLIENT_LOCALE_ALIASES, normalizeClientLocale } from "./client-locales.mjs";
import { isTextMap } from "./tenant-text.mjs";

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
// The em-dash title separator, as a Unicode escape so no source line of this repo carries a
// literal em dash (the repo's own no-em-dash-in-diffs rule).
const TITLE_SEPARATOR = "\u2014";
const escapeHtml = (text) => text.replace(/[&<>]/g, (c) => HTML_ESCAPES[c]);

/** The one inline construct these pages use: `**bold**`. Everything else is escaped text. */
function inline(text) {
  return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

/**
 * Converts a small Markdown subset (`#`/`##`/`###` headings, `-`/`*` list items, blank-line
 * paragraphs, `**bold**`) to an HTML fragment. A non-blank line that is not itself a heading
 * or list marker continues whatever came right before it (a wrapped list item stays one
 * `<li>`, a wrapped paragraph line stays one `<p>`), matching how these source files are
 * actually wrapped for readability. Anything this subset does not otherwise recognize still
 * reaches the page as plain text rather than being dropped.
 */
function markdownToHtml(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  let list = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    html.push(`<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (list.length === 0) return;
    html.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
    list = [];
  };

  for (const line of lines) {
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const item = /^[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (item) {
      flushParagraph();
      list.push(item[1]);
    } else if (line.trim() === "") {
      flushParagraph();
      flushList();
    } else if (list.length > 0) {
      list[list.length - 1] += ` ${line.trim()}`;
    } else {
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  flushList();
  return html.join("\n");
}

/** The `<html lang>` of a page: the tenant's own `locale`, reduced to its primary subtag the way
 * `chatStrings` reads it, so "it-IT" and "it" both give "it". The page's text is the tenant's own
 * and is in that language; only the title words come from the phrasebook (LOR-569). */
function documentLanguage(locale) {
  return String(locale ?? "en").toLowerCase().split("-")[0];
}

/** The product's stylesheet for every legal page (`legal.css`, next to this module). It holds no
 * colour of the tenant's: those arrive as the custom properties `tokenStyle` writes into each page. */
const STYLESHEET = readFileSync(fileURLToPath(new URL("./legal.css", import.meta.url)), "utf8");
const STYLESHEET_PATH = "legal/legal.css";

/** A colour a tenant wrote (`brand.pwa` takes any non-empty string) may not end the declaration it is
 * printed into, nor the `<style>` element around it. */
function cssValue(value) {
  if (!/^[#\w(),.%\s/+-]+$/.test(value)) throw new Error(`legal page: "${value}" is not a colour value that can be written into a stylesheet`);
  return value;
}

/**
 * The tenant's colours for the legal pages, as custom properties: the page surface from
 * `brand.pwa` (the same two values the manifest paints, light and dark) and the link colour from
 * `brand.theme.accent` (the accent the head's buttons and links use). Each one is written only when
 * the tenant gave it; `legal.css` falls back to the browser's own `Canvas`/`LinkText` otherwise, so
 * a tenant with no dark colour still gets a dark page rather than a white one.
 */
function tokenStyle(tenant) {
  const { pwa, theme } = tenant.brand;
  const light = { "--legal-bg": pwa.backgroundColor, "--legal-accent": theme?.accent };
  const dark = { "--legal-bg": pwa.backgroundColorDark, "--legal-accent": theme?.dark.accent };
  const block = (tokens) => Object.entries(tokens).filter(([, value]) => value !== undefined).map(([name, value]) => `${name}:${cssValue(value)};`).join("");
  const lightCss = block(light);
  const darkCss = block(dark);
  return [lightCss && `:root{${lightCss}}`, darkCss && `@media (prefers-color-scheme:dark){:root{${darkCss}}}`].filter(Boolean).join("\n");
}

/** Wraps a rendered fragment in a standalone document that links the product stylesheet
 * (`stylesheet` is its path from this page) and carries the tenant's colour tokens inline. The
 * whole content sits in one `<main>`, so the page has the landmark a screen reader jumps to and no
 * content outside a region. `nav` and `script` are each empty or a whole element ending in a
 * newline. */
function wrapDocument(lang, title, bodyHtml, { nav = "", script = "", tokens = "", stylesheet }) {
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<link rel="stylesheet" href="${escapeHtml(stylesheet)}">
${tokens ? `<style>\n${tokens}\n</style>\n` : ""}</head>
<body>
<main>
${nav}${bodyHtml}
</main>
${script}</body>
</html>
`;
}

/**
 * Replaces `{{retentionDays}}` in a legal page with the tenant's decided
 * `retention.conversationsDays` (LOR-421), so the number the employee reads on the privacy
 * page is the same number `render-librechat.mjs` rendered into
 * `interface.temporaryChatRetention`, not a copy that can drift. The token is the tenant's
 * own prose in the tenant's own language (the privacy pages are Italian text the tenant
 * authors); this pass only substitutes the number, exactly like `titlePrompt`'s `{convo}`
 * placeholder in `render-librechat.mjs`. A page that uses the token while the tenant has
 * decided no retention fails the render naming both, rather than printing an empty slot or
 * the raw braces: the whole point of the repetition is that the number is real.
 */
function fillRetentionTokens(markdown, source, tenant) {
  if (!/\{\{retentionDays\}\}/.test(markdown)) return markdown;
  if (tenant.retention === undefined) {
    throw new Error(
      `${source} uses {{retentionDays}} but tenant "${tenant.id}" has no retention block to resolve it against`,
    );
  }
  return markdown.replaceAll("{{retentionDays}}", String(tenant.retention.conversationsDays));
}

const asHtml = (path) => path.replace(/\.md$/, ".html");

/**
 * The pages behind one policy link (`kind` is `privacy` or `terms`). A string in `tenant.legal` is
 * one file and one page at its own path, as it always was. A map keyed by language tag is one page
 * per language, each at its own file's path with `.html` (`legal/it/privacy.html`), plus the page
 * the link names, `legal/privacy.html`: the default language's text, which sends a reader whose
 * head is in another language to that language's page (see `selectorScript`). Default language
 * first.
 *
 * @returns {{ url: string, selector: boolean, variants: Array<{ code: string, source: string, out: string }> }}
 */
export function legalPage(tenant, kind) {
  const files = tenant.legal[kind];
  const defaultCode = normalizeClientLocale(tenant.locale.default);
  if (!isTextMap(files)) {
    return { url: asHtml(files), selector: false, variants: [{ code: defaultCode, source: files, out: asHtml(files) }] };
  }
  const variants = Object.entries(files)
    .map(([tag, source]) => ({ code: normalizeClientLocale(tag), source, out: asHtml(source) }))
    .sort((a, b) => (b.code === defaultCode) - (a.code === defaultCode));
  return { url: `legal/${kind}.html`, selector: true, variants };
}

/** Every markdown file a tenant's legal pages are written from, relative to the tenant directory. */
export function legalSources(tenant) {
  return ["privacy", "terms"].flatMap((kind) => legalPage(tenant, kind).variants.map((variant) => variant.source));
}

/** The language's name in that language (`italiano`, `English`): what a reader looks for in a switch. */
const languageName = (code) => new Intl.DisplayNames([code], { type: "language" }).of(code);

/** Links to the other languages' pages, from the page written at `from`, the current one unlinked. */
function languageNav(page, current, from) {
  const items = page.variants.map(({ code, out }) =>
    code === current
      ? `<strong lang="${escapeHtml(code)}">${escapeHtml(languageName(code))}</strong>`
      : `<a href="${escapeHtml(posix.relative(posix.dirname(from), out))}" hreflang="${escapeHtml(code)}" lang="${escapeHtml(code)}">${escapeHtml(languageName(code))}</a>`,
  );
  return `<nav>${items.join(" | ")}</nav>\n`;
}

/**
 * The one script of the page a policy link names: it opens the page in the language the head is in.
 * It reads what the head reads, in the head's order: the `lang` cookie the language picker sets,
 * and only when that is empty the stored choice, each read on its own so a blocked store does not
 * hide a cookie. Whichever comes first decides, a language the tenant does not list included (the
 * head shows it, this page has no text for it, so it stays on the default). With neither, or in the
 * default language, the page already on screen is the right one, which is also what a reader
 * without script gets. The head's own tenant default is this page's default language, so the
 * browser's language is not consulted, for the same reason the head does not (`docs/head/language.md`,
 * "The head opens in the tenant's language").
 */
function selectorScript(page, tenant) {
  const codes = page.variants.map((variant) => variant.code);
  const known = {};
  for (const tag of [...CLIENT_LOCALES, ...Object.keys(CLIENT_LOCALE_ALIASES)]) {
    const code = normalizeClientLocale(tag);
    if (codes.includes(code)) known[tag.toLowerCase()] = code;
  }
  const pages = Object.fromEntries(page.variants.map(({ code, out }) => [code, posix.relative(posix.dirname(page.url), out)]));
  const json = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
  return `<script>
(function () {
  var own = Object.prototype.hasOwnProperty;
  var known = ${json(known)};
  var pages = ${json(pages)};
  var home = ${json(normalizeClientLocale(tenant.locale.default))};
  var code = function (tag) {
    tag = String(tag || "").replace(/_/g, "-").toLowerCase();
    if (own.call(known, tag)) return known[tag];
    tag = tag.split("-")[0];
    return own.call(known, tag) ? known[tag] : undefined;
  };
  var fromCookie = function () {
    try {
      var found = /(?:^|; )lang=([^;]*)/.exec(document.cookie);
      return found ? decodeURIComponent(found[1]) : "";
    } catch (e) { return ""; }
  };
  var fromStore = function () {
    try {
      var value = localStorage.getItem("lang");
      try { value = JSON.parse(value); } catch (e) {}
      return value;
    } catch (e) { return ""; }
  };
  var wanted = code(fromCookie() || fromStore()) || home;
  if (wanted !== home && own.call(pages, wanted)) location.replace(pages[wanted]);
})();
</script>
`;
}

/** Reads `<tenantDir>/<source>`, renders it, and returns the document for a page in language `code`. */
function renderVariant(tenantDir, tenant, page, variant, kind, { entry }) {
  const markdown = fillRetentionTokens(readFileSync(join(tenantDir, variant.source), "utf8"), variant.source, tenant);
  const words = chatStrings(variant.code).legal;
  const title = `${words[kind]} ${TITLE_SEPARATOR} ${tenant.persona.name}`;
  const from = entry ? page.url : variant.out;
  const extras = page.selector ? { nav: languageNav(page, variant.code, from), script: entry ? selectorScript(page, tenant) : "" } : {};
  // A one-file page keeps the tenant's own `locale` as its language, whatever tag the tenant wrote.
  const lang = documentLanguage(page.selector ? variant.code : tenant.locale.default);
  const stylesheet = posix.relative(posix.dirname(from), STYLESHEET_PATH);
  return wrapDocument(lang, title, markdownToHtml(markdown), { ...extras, tokens: tokenStyle(tenant), stylesheet });
}

function write(outDir, path, content) {
  const outPath = join(outDir, path);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content);
  return outPath;
}

/**
 * Renders `tenant.legal.privacy` and `tenant.legal.terms` (Markdown, read relative to
 * `tenantDir`) into HTML under `outDir`, at the same relative path with a `.html` extension
 * (matching the URL `render-librechat.mjs`'s `buildInterface` derives from the same fields).
 * A tenant that gives a policy in several languages gets a page per language and the page the
 * link names (`legalPage`). A page may carry `{{retentionDays}}`, filled here from
 * `tenant.retention` before the Markdown pass (LOR-421, see `fillRetentionTokens`). Returns the
 * path of the page each link names; never touches anything else under `outDir`.
 *
 * This only produces the bytes: copying `outDir`'s legal pages into whatever directory the
 * container serves as static files is the overlay image's job (LOR-376/LOR-386), noted in the
 * PR since no compose volume or overlay does that yet.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {string} tenantDir - the tenant directory `legal.privacy`/`legal.terms` are relative to.
 * @param {string} outDir
 * @returns {{ privacy: string, terms: string }}
 */
export function renderLegal(tenant, tenantDir, outDir) {
  const written = {};
  write(outDir, STYLESHEET_PATH, STYLESHEET);
  for (const kind of ["privacy", "terms"]) {
    const page = legalPage(tenant, kind);
    for (const variant of page.variants) write(outDir, variant.out, renderVariant(tenantDir, tenant, page, variant, kind, { entry: false }));
    written[kind] = page.selector
      ? write(outDir, page.url, renderVariant(tenantDir, tenant, page, page.variants[0], kind, { entry: true }))
      : join(outDir, page.url);
  }
  return written;
}
