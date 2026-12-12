// LOR-688: what an SVG may carry to be a picture here. A logo uploaded in Settings is embedded into the voice avatars
// (`render-avatars.mjs`), rasterised on the box, and served back to the browser, so it must be a plain drawing: no script,
// no event handler, no embedded document, nothing that points outside the file, no DTD or entity (the way a file is
// made to read another file or grow a billion times). `svgProblem` is the one judge both the Settings upload and the
// renderer call; it answers in words an administrator can act on, or null when the picture is a plain drawing.
//
// Judged on the text, not on a parse, so a file that is broken XML is judged by what it says it contains. Comments are
// dropped first (a commented-out tag is not in the picture, and a tag is never hidden by one: XML has no tag split by a
// comment); numeric and named character references in attribute values are decoded before a value is read, so
// `&#106;avascript:` is seen as what it is.

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", tab: "\t", newline: "\n", lpar: "(", rpar: ")", sol: "/", num: "#" };

function decode(value) {
  return value.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));?/gi, (all, hex, dec, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? all;
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** A value that points inside the same document: `#id` and nothing else. */
const SAME_DOCUMENT = /^#[^\s#()'"]+$/;
const FORBIDDEN_ELEMENTS = [
  ["script", "a <script> element"],
  ["foreignObject", "a <foreignObject> element (it embeds another document)"],
  ["iframe", "an <iframe> element"],
  ["object", "an <object> element"],
  ["embed", "an <embed> element"],
];
const ATTRIBUTE = /([^\s"'<>\/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const LINKING = /^(?:[\w-]+:)?(?:href|src)$/i;
const URL_FUNCTION = /url\s*\(\s*(["']?)([^)]*?)\1\s*\)/gi;

/** `url(...)` calls of a text (a CSS block or an attribute value) that are not `url(#fragment)`; returns the first target or null. */
function foreignUrl(text) {
  for (const match of decode(text).matchAll(URL_FUNCTION)) {
    if (!SAME_DOCUMENT.test(match[2].trim())) return match[2].trim();
  }
  return null;
}

/**
 * Why `svgText` is not a plain drawing, in a sentence for the person who uploaded it, or null when it is one.
 * @param {string} svgText
 * @returns {string | null}
 */
export function svgProblem(svgText) {
  const text = String(svgText).replace(/<!--[\s\S]*?-->/g, "");
  if (/<!DOCTYPE/i.test(text)) return "it has a DOCTYPE declaration, which can pull in other files; export the SVG again without one";
  if (/<!ENTITY|<!ELEMENT|<!ATTLIST|<!NOTATION/i.test(text)) return "it declares entities, which can read other files or inflate the drawing; export the SVG again without them";
  if (/<\?xml-stylesheet/i.test(text)) return "it links an external style sheet";
  for (const [tag, what] of FORBIDDEN_ELEMENTS) {
    if (new RegExp(`<\\s*${tag}(?![\\w:-])`, "i").test(text)) return `it contains ${what}; a picture cannot run or embed anything`;
  }
  for (const style of text.matchAll(/<\s*style\b[^>]*>([\s\S]*?)<\s*\/\s*style\s*>/gi)) {
    const css = decode(style[1].replace(/<!\[CDATA\[|\]\]>/g, ""));
    if (/@\s*import\b/i.test(css)) return "its <style> imports another style sheet with @import";
    const url = foreignUrl(css);
    if (url !== null) return `its <style> reaches outside the file with url(${url.slice(0, 60)}); only url(#name) of the same drawing is allowed`;
    if (/expression\s*\(|javascript\s*:/i.test(css)) return "its <style> carries script";
  }
  for (const match of text.matchAll(ATTRIBUTE)) {
    const name = match[1];
    const raw = match[2] ?? match[3] ?? "";
    const value = decode(raw).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (/^(?:[\w-]+:)?on[a-z]/i.test(name)) return `it has an event handler (${name}=...); a picture cannot run script`;
    if (LINKING.test(name) && !SAME_DOCUMENT.test(value)) return `its ${name} points to "${value.slice(0, 60)}"; only a link inside the same drawing (#name) is allowed, no web address, data: URL, file or relative path`;
    if (/^(?:[\w-]+:)?attributeName$/i.test(name) && /^(?:[\w-]+:)?(?:href|src|on[a-z]*)$/i.test(value)) return `it animates ${value}, which could point the drawing outside itself`;
    const url = foreignUrl(raw);
    if (url !== null) return `${name} reaches outside the file with url(${url.slice(0, 60)}); only url(#name) of the same drawing is allowed`;
    if (/javascript\s*:/i.test(value)) return `${name} carries script (javascript:)`;
  }
  return null;
}
