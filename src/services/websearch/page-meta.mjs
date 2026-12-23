// What a page says about itself for a card: its title and the address of its main picture, as its own markup declares them
// (`og:image`, then `twitter:image`, then the `image` of its JSON-LD). No picture is ever fetched here.
//
// All of it is the page's own untrusted words: each value is one bounded line, and an address is kept only when it is `https` and
// passes the address policy `web_fetch` holds a page to (url-guard.mjs). One linear pass over the markup: every search moves
// forward, and an unterminated construct ends the scan.

import { parseTarget, resolvePublic } from "./url-guard.mjs";
import { decodeEntities } from "./entities.mjs";

export const MAX_TITLE_CHARS = 200;
/** The longest picture address the head draws (`MAX_URL_CHARS`, the fork's `surfaces` routes). */
export const MAX_PICTURE_CHARS = 2_000;
const MAX_TAG_CHARS = 8_192;
const MAX_LD_CHARS = 200_000;
const MAX_LD_NODES = 2_000;
/** How many declared addresses of each source are judged: each one may cost a name lookup. */
const MAX_CANDIDATES = 3;
/** For all the name lookups together: they follow the page's read, outside its deadline, and the page names the hosts. */
export const PICTURE_TIMEOUT_MS = 3_000;

/** Each `meta` name that declares a picture, with the rank of its source. A Map: the names are the page's, `constructor` among them. */
const PICTURE_PROPERTIES = new Map([["og:image", 0], ["og:image:url", 0], ["og:image:secure_url", 0], ["twitter:image", 1], ["twitter:image:src", 1]]);
const SKIPPED_TAGS = new Set(["style", "noscript", "template", "textarea"]);
/** Whose pictures are not the page's: a byline's face, a publisher's logo. */
const NOT_THE_PAGE = new Set(["author", "creator", "publisher", "review", "comment"]);
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** The index of the `>` that closes the tag whose attributes start at `from`, a quoted `>` not counting; -1 when nothing does. */
function tagEnd(src, from) {
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === ">") return i;
    if (c === "=") {
      while (i + 1 < src.length && " \t\r\n".includes(src[i + 1])) i++;
      const quote = src[i + 1];
      if (quote === '"' || quote === "'") {
        i = src.indexOf(quote, i + 2);
        if (i === -1) return -1;
      }
    }
  }
  return -1;
}

function attributes(text) {
  const found = {};
  if (text.length > MAX_TAG_CHARS) return found;
  for (const [, name, double, single, bare] of text.matchAll(ATTRIBUTE)) {
    found[name.toLowerCase()] ??= decodeEntities(double ?? single ?? bare ?? "");
  }
  return found;
}

/** The addresses under `image`, then `thumbnailUrl`, of a JSON-LD block, breadth first so the page's own entity comes before what it nests. */
function structuredPictures(json) {
  let root;
  try {
    root = JSON.parse(json);
  } catch {
    return [];
  }
  const images = [];
  const thumbnails = [];
  const queue = [root];
  const addresses = (value, into) => {
    for (const one of Array.isArray(value) ? value.slice(0, MAX_CANDIDATES) : [value]) {
      const address = typeof one === "string" ? one : (one?.url ?? one?.contentUrl);
      if (typeof address === "string") into.push(address);
    }
  };
  for (let at = 0; at < queue.length && at < MAX_LD_NODES; at++) {
    const node = queue[at];
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && queue.length < MAX_LD_NODES; i++) queue.push(node[i]);
      continue;
    }
    addresses(node.image, images);
    addresses(node.thumbnailUrl, thumbnails);
    for (const [key, value] of Object.entries(node)) {
      if (!NOT_THE_PAGE.has(key) && value !== null && typeof value === "object" && queue.length < MAX_LD_NODES) queue.push(value);
    }
  }
  return [...images, ...thumbnails];
}

const oneLine = (text) => text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();

/** The title and the declared picture addresses, best source first, of `html`. */
function declared(html) {
  // ASCII-only lowercasing keeps every index aligned with `html`.
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const sources = [[], [], []];
  let title = "";
  let ogTitle = "";
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const name = /^\/?[a-z][a-z0-9-]*/.exec(lower.slice(lt + 1, lt + 14))?.[0];
    if (!name) {
      i = lt + 1;
      continue;
    }
    const gt = tagEnd(html, lt + 1 + name.length);
    if (gt === -1) break;
    i = gt + 1;
    if (name === "meta") {
      const tag = attributes(html.slice(lt + 5, gt));
      const property = (tag.property ?? tag.name ?? "").toLowerCase();
      const content = tag.content?.trim();
      if (!content) continue;
      const source = PICTURE_PROPERTIES.get(property);
      if (source !== undefined) sources[source].push(content);
      else if (property === "og:title") ogTitle ||= content;
    } else if (name === "script" || name === "title" || SKIPPED_TAGS.has(name)) {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      if (name === "title") title ||= oneLine(decodeEntities(html.slice(i, Math.min(close, i + MAX_TAG_CHARS))));
      else if (name === "script" && close - i <= MAX_LD_CHARS && attributes(html.slice(lt + 7, gt)).type?.toLowerCase() === "application/ld+json") {
        sources[2].push(...structuredPictures(html.slice(i, close)));
      }
      i = close;
    }
  }
  return { title: title || oneLine(ogTitle), pictures: sources.flatMap((list) => list.slice(0, MAX_CANDIDATES)) };
}

/** `address` as the absolute public `https` address a card may hold, or null. */
async function publicPicture(address, pageUrl, resolver) {
  try {
    const { url, host, literal } = parseTarget(new URL(address, pageUrl).href);
    if (url.protocol !== "https:" || url.href.length > MAX_PICTURE_CHARS) return null;
    if (!literal) await resolvePublic(host, resolver);
    return url.href;
  } catch {
    return null;
  }
}

/**
 * `{ title?, picture? }` of the page at `pageUrl`, a key absent when the page declares nothing usable for it.
 * `resolver` is `dns.promises.lookup`-shaped, the reader's own; past `timeoutMs` of lookups there is no picture.
 */
export async function pageMeta(html, pageUrl, resolver, timeoutMs = PICTURE_TIMEOUT_MS) {
  const { title, pictures } = declared(html);
  const meta = {};
  if (title) meta.title = title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS).toWellFormed()}…` : title;
  if (!pictures.length) return meta;
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs, false)));
  try {
    for (const address of pictures) {
      const picture = await Promise.race([publicPicture(address, pageUrl, resolver), late]);
      if (picture === false) break;
      if (picture) {
        meta.picture = picture;
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return meta;
}
