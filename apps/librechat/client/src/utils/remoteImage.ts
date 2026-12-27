/**
 * What the page may request by itself when it draws text or a card that a model, or somebody else, wrote
 * (docs/develop/head/tool-files.md, "A picture of another site waits for a press"). A picture of another origin is never requested without a press: its address
 * can carry out whatever the writer had read.
 */

/**
 * The address a browser would request for this picture when it is of another origin, or null when there is nothing to
 * hold: the head's own path, `data:`, `blob:`, or a source no browser fetches. Resolved by the URL parser the browser
 * uses, so protocol-relative, upper case, backslash and embedded-newline spellings are read as the browser reads them.
 */
export function remoteImageAddress(src: string | null | undefined): URL | null {
  if (!src) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(src, document.baseURI);
  } catch {
    return null;
  }
  const web = url.protocol === 'http:' || url.protocol === 'https:';
  return web && url.origin !== window.location.origin ? url : null;
}

const SHOWN = 72;
const HEAD = 44;
const TAIL = 24;

/** The address cut in the middle, keeping the site, the end, and a mark of the query when the cut hides it. */
export function shortAddress(address: string): string {
  if (address.length <= SHOWN) {
    return address;
  }
  const query = address.indexOf('?');
  const hidden = query >= HEAD && query < address.length - TAIL;
  return `${address.slice(0, HEAD)}…${hidden ? '?…' : ''}${address.slice(-TAIL)}`;
}

const codePoint = (hex: string, radix: number, kept: string): string => {
  const value = parseInt(hex, radix);
  return value <= 0x10ffff ? String.fromCodePoint(value) : kept;
};

/**
 * The keys mermaid's `secure` list refuses from a directive or a frontmatter, however either is spelled: mermaid's own
 * defaults and the ones that change what drawing requests. The lock under the patterns below; a press lifts it.
 */
export const LOCKED_DIAGRAM_KEYS: readonly string[] = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'suppressErrorRendering',
  'maxEdges',
  'themeCSS',
  'fontFamily',
  'altFontFamily',
  'htmlLabels',
  'dompurifyConfig',
];

/**
 * A diagram's source with the spellings mermaid, YAML, JSON, CSS and HTML would undo already undone. `spaced` reads a
 * written `\t`, `\n`, `\f` or `\r` as the white space JSON and YAML make of it, which CSS takes after a hex escape.
 */
function decodeDiagram(source: string, spaced: boolean): string {
  const joined = source.replace(/\\\r?\n\s*/g, '');
  const unescaped = (spaced ? joined.replace(/\\[tnfr]/g, ' ') : joined)
    .replace(
      /\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|U([0-9a-f]{8}))/gi,
      (kept, x?: string, u?: string, long?: string) => codePoint(x ?? u ?? long ?? '', 16, kept),
    )
    /* A CSS hex escape takes one space, tab or newline after it. */
    .replace(/\\([0-9a-f]{1,6})(?:\r\n|[ \t\n\f\r])?/gi, (kept, hex: string) =>
      codePoint(hex, 16, kept),
    )
    .replace(/\\(.)/g, '$1')
    /* Mermaid's own entity codes: `#58;`, `#colon;`. */
    .replace(/#(\d+);/g, '&#$1;')
    .replace(/#([a-z]+);/gi, '&$1;');
  /* A textarea's content is text to the parser: this decodes entities and can create no element. */
  const decoder = document.createElement('textarea');
  decoder.innerHTML = unescaped.replace(/</g, '&lt;');
  return decoder.value;
}

/**
 * What makes mermaid request a file while it draws: a picture in a shape, an icon address, CSS. `%%}%%` is what
 * mermaid's cleaner removes to join two halves into a directive.
 */
const REACHES: readonly RegExp[] = [
  /%%\}%%/,
  /url\s*\(\s*(?!["']?\s*(?:#|data:))/i,
  /@import|image-set\s*\(/i,
  /!\[[^\]]*\]\s*\(/,
  /@\{[\s\S]*\bimg\b/i,
  /\bproperties\b[\s\S]*\bicon\b/i,
];

/** A tag other than the few that format words, written with no attribute. A class diagram's `<<name>>` is not one. */
const OTHER_TAG = /<(?=[a-z!/?])(?!\/?(?:br|b|i|strong|em|sub|sup|code|span)\s*\/?>)/i;
const STEREOTYPE = /<<\s*\w+\s*>>/g;

/**
 * Configuration a diagram may carry and still draw by itself. Everything else mermaid reads from a directive or a
 * frontmatter (`themeCSS`, `fontFamily`, `htmlLabels`, `securityLevel`, ...) can change what it requests.
 */
const SETTINGS = new Set([
  'config',
  'theme',
  'themeVariables',
  'direction',
  'curve',
  'nodeSpacing',
  'rankSpacing',
  'spacing',
  'flowchart',
  'sequence',
]);
const WORD = /^[\w-]+$/;
const COLOUR = /^(?:#[0-9a-f]{3,8}|[a-z]+|\d+(?:\.\d+)?(?:px)?|(?:rgb|hsl)a?\([\d\s.,%]*\))$/i;

function allowedSetting(key: string, value: unknown, parent: string): boolean {
  const themed = parent === 'themeVariables';
  if (!themed && !SETTINGS.has(key)) {
    return false;
  }
  if (value != null && typeof value === 'object') {
    return (
      !themed && Object.entries(value).every(([name, inner]) => allowedSetting(name, inner, key))
    );
  }
  return (themed ? COLOUR : WORD).test(String(value));
}

/** A `%%{init: {...}}%%` directive that sets nothing but the allowed settings. */
function allowedDirective(text: string): boolean {
  const body = /^%%\{\s*init(?:ialize)?\s*:\s*(\{[\s\S]*?\})\s*\}%%/.exec(text)?.[1];
  if (body == null) {
    return false;
  }
  try {
    const settings: object = JSON.parse(body.replace(/'/g, '"'));
    return Object.entries(settings).every(([key, value]) => allowedSetting(key, value, ''));
  } catch {
    return false;
  }
}

/**
 * A frontmatter read line by line: a title, and allowed settings as plain `key: value` lines. Any other spelling YAML
 * accepts (flow style, anchors, escapes, continued lines) is not read and holds the diagram.
 */
function allowedFrontmatter(body: string): boolean {
  const open: { indent: number; key: string }[] = [];
  return body.split('\n').every((line) => {
    if (/^\s*(?:#.*)?$/.test(line)) {
      return true;
    }
    const match = /^( *)([A-Za-z]\w*) *:(?: +(.*?))? *$/.exec(line);
    if (match == null) {
      return false;
    }
    const [, spaces, key, raw = ''] = match;
    while (open.length > 0 && open[open.length - 1].indent >= spaces.length) {
      open.pop();
    }
    const parent = open[open.length - 1]?.key ?? '';
    if (parent === '' && key === 'title') {
      return !/^[{[&*!|>]|\\/.test(raw);
    }
    if (raw === '') {
      open.push({ indent: spaces.length, key });
      return SETTINGS.has(key) && parent !== 'themeVariables';
    }
    const value = /^(["'])(.*)\1$/.exec(raw)?.[2] ?? raw;
    return allowedSetting(key, value, parent);
  });
}

/** Whether the diagram configures mermaid beyond the allowed settings. */
function configures(source: string): boolean {
  const text = source.replace(/\r\n?/g, '\n');
  for (let at = text.indexOf('%%{'); at >= 0; at = text.indexOf('%%{', at + 1)) {
    if (!allowedDirective(text.slice(at))) {
      return true;
    }
  }
  if (!/^\s*---/.test(text)) {
    return false;
  }
  const body = /^\s*?\n?([ \t]*)---[ \t]*\n([\s\S]*?)\n\1---[ \t]*(?:\n|$)/.exec(text);
  if (body == null) {
    return true;
  }
  const indent = body[1].length;
  const lines = body[2].split('\n').map((line) => line.slice(indent));
  return !allowedFrontmatter(lines.join('\n'));
}

/**
 * Null when the diagram is one mermaid may draw by itself. Otherwise the addresses that could be read in it, possibly
 * none or not all of them: it is held for what it could request, not for an address that can be spelled out.
 */
export function diagramReach(source: string): readonly string[] | null {
  const decoded = decodeDiagram(source, true);
  const reaches = [source, decoded, decodeDiagram(source, false)].some(
    (text) =>
      OTHER_TAG.test(text.replace(STEREOTYPE, '')) || REACHES.some((pattern) => pattern.test(text)),
  );
  if (!reaches && !configures(source)) {
    return null;
  }
  const written = decoded.match(/(?:https?:|(?<![:\w])\/\/)[^\s"'`()<>{}|]+/gi) ?? [];
  const addresses = written
    .map((found) => remoteImageAddress(found)?.href)
    .filter((href): href is string => href != null);
  return [...new Set(addresses)];
}
