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

/** A diagram's source with the spellings mermaid, YAML, JSON, CSS and HTML would undo already undone. */
function decodeDiagram(source: string): string {
  const unescaped = source
    .replace(/\\\r?\n\s*/g, '')
    .replace(
      /\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|U([0-9a-f]{8}))/gi,
      (kept, x?: string, u?: string, long?: string) => codePoint(x ?? u ?? long ?? '', 16, kept),
    )
    .replace(/\\([0-9a-f]{1,6}) ?/gi, (kept, hex: string) => codePoint(hex, 16, kept))
    .replace(/\\(.)/g, '$1')
    /* Mermaid's own entity codes: `#58;`, `#colon;`. */
    .replace(/#(\d+);/g, '&#$1;')
    .replace(/#([a-z]+);/gi, '&$1;');
  /* A textarea's content is text to the parser: this decodes entities and can create no element. */
  const decoder = document.createElement('textarea');
  decoder.innerHTML = unescaped.replace(/</g, '&lt;');
  return decoder.value;
}

/** What makes mermaid request a file while it draws: a picture in a label or a shape, an icon address, CSS. */
const REACHES: readonly RegExp[] = [
  /<\s*(?:img|image|picture|source|video|audio|svg|feimage|use|style|link|object|embed|iframe|input)\b/i,
  /url\s*\(\s*(?!["']?\s*(?:#|data:))/i,
  /@import|image-set\s*\(/i,
  /!\[[^\]]*\]\s*\(/,
  /@\{[\s\S]*\bimg\b/i,
  /\bproperties\b[\s\S]*\bicon\b/i,
];

/**
 * Null when drawing this diagram requests nothing. Otherwise the addresses that could be read in it, possibly none:
 * a diagram that could request a file is held whether or not its address can be spelled out.
 */
export function diagramReach(source: string): readonly string[] | null {
  const decoded = decodeDiagram(source);
  if (!REACHES.some((pattern) => pattern.test(decoded) || pattern.test(source))) {
    return null;
  }
  const written = decoded.match(/(?:https?:|(?<![:\w])\/\/)[^\s"'`()<>{}|]+/gi) ?? [];
  const addresses = written
    .map((found) => remoteImageAddress(found)?.href)
    .filter((href): href is string => href != null);
  return [...new Set(addresses)];
}
