// `web_fetch`: the page reader. GET only, public addresses only (url-guard.mjs),
// every redirect hop judged again from scratch, response size and total time capped.
//
// Redirects are followed by hand, never by the HTTP client: a `Location` is attacker-controlled
// input, so each hop goes through the same `parseTarget` + pinned lookup as the first request.
// Credentials, cookies and custom headers are never sent, so there is nothing to strip when a
// hop changes origin.

import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockedTargetError, parseTarget, pinnedLookup } from "./url-guard.mjs";
import { decodeEntities } from "./entities.mjs";
import { pageMeta } from "./page-meta.mjs";

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const TIMEOUT_MS = 15_000;
export const MAX_TEXT_CHARS = 100_000;

const TEXT_TYPE = /^(text\/|application\/(json|xml|xhtml\+xml|javascript|ld\+json)|[^;]*\+(json|xml))/i;

const defaultTransport = { "http:": http.request, "https:": https.request };

function getOnce(target, { transport, resolver, signal, maxBytes, anyType }) {
  return new Promise((resolve, reject) => {
    const request = transport[target.url.protocol];
    const req = request(
      target.url,
      {
        method: "GET",
        agent: false,
        signal,
        lookup: pinnedLookup(resolver),
        headers: { "user-agent": "vera-websearch/1.0", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.1", "accept-encoding": "identity" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          resolve({ status, location: String(res.headers.location) });
          return;
        }
        const type = String(res.headers["content-type"] || "");
        if (!TEXT_TYPE.test(type)) {
          res.destroy();
          // Who only asks for the status (a release check) takes the answer without the body.
          if (anyType) {
            resolve({ status, type, body: "", truncated: false });
            return;
          }
          reject(new Error(`unsupported content type ${type || "(none)"}; only text, JSON and XML pages are read`));
          return;
        }
        const chunks = [];
        let size = 0;
        let truncated = false;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            truncated = true;
            chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const finish = () => resolve({ status, type, body: Buffer.concat(chunks).toString("utf8"), truncated });
        res.on("end", finish);
        res.on("close", () => {
          if (truncated) finish();
        });
        res.on("error", (e) => {
          if (!truncated) reject(e);
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Fetches `rawUrl` and returns `{ status, url, type, body, truncated }`. Rejects with
 * BlockedTargetError for a refused target (first hop or any redirect), or Error for timeouts,
 * transport failures, too many redirects and non-text responses.
 * `anyType` answers a non-text response with its status and an empty body instead of refusing it.
 * Options exist for tests: `transport` ({ "http:": fn, "https:": fn }) and `resolver`.
 */
export async function fetchPage(rawUrl, opts = {}) {
  const {
    transport = defaultTransport,
    resolver = dnsLookup,
    maxBytes = MAX_BYTES,
    maxRedirects = MAX_REDIRECTS,
    timeoutMs = TIMEOUT_MS,
    anyType = false,
  } = opts;
  const signal = AbortSignal.timeout(timeoutMs);
  let current = String(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = parseTarget(current);
    let result;
    try {
      result = await getOnce(target, { transport, resolver, signal, maxBytes, anyType });
    } catch (e) {
      if (signal.aborted) throw new Error(`timed out after ${timeoutMs}ms`);
      throw e;
    }
    if (result.location === undefined) return { status: result.status, url: target.url.href, type: result.type, body: result.body, truncated: result.truncated };
    try {
      current = new URL(result.location, target.url).href;
    } catch {
      throw new BlockedTargetError("redirect to an invalid URL");
    }
  }
  throw new Error(`more than ${maxRedirects} redirects`);
}

const RAW_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);
const BLOCK_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "br"]);
export const MAX_HTML_CHARS = 1_000_000;

/**
 * Cheap HTML to text: drops script/style/comments and tags, decodes the common entities.
 * One linear pass: every search moves forward and a missing terminator drops the rest of the
 * input instead of being rescanned from the next opener, so hostile input such as
 * `<script ` repeated cannot make it quadratic. Input beyond MAX_HTML_CHARS is ignored.
 */
export function htmlToText(html) {
  const src = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  // ASCII-only lowercasing keeps every index aligned with `src` (toLowerCase would turn "\u0130" into two units).
  const lower = src.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const lastGt = src.lastIndexOf(">");
  const out = [];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      out.push(src.slice(i));
      break;
    }
    out.push(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      if (end === -1) break;
      out.push(" ");
      i = end + 3;
      continue;
    }
    // No `>` anywhere after this point: this `<` and every later one is literal text.
    if (lastGt < lt) {
      out.push(src.slice(lt));
      break;
    }
    const gt = src.indexOf(">", lt + 1);
    const name = /^\/?([a-z][a-z0-9]*)/.exec(lower.slice(lt + 1, lt + 12))?.[1];
    if (name && !lower.startsWith("/", lt + 1) && RAW_TEXT_TAGS.has(name) && !/[a-z0-9]/.test(lower[lt + 1 + name.length] ?? " ")) {
      const close = lower.indexOf(`</${name}`, gt + 1);
      if (close === -1) break;
      const closeGt = src.indexOf(">", close);
      if (closeGt === -1) break;
      out.push(" ");
      i = closeGt + 1;
      continue;
    }
    out.push(name && lower.startsWith("/", lt + 1) && BLOCK_TAGS.has(name) ? "\n" : name === "br" ? "\n" : " ");
    i = gt + 1;
  }
  return decodeEntities(out.join(""))
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * One page as text, through the guarded reader (`fetchPage`): `{ status, url, type, text, truncated }`, `text` cut at `maxChars` (default `MAX_TEXT_CHARS`).
 * With `describe`, an HTML page that answered below 400 also carries its `title` and main `picture` where it declares them (`pageMeta`).
 * Rejects as `fetchPage` does. The one place a page body becomes the text a tool or a research run reads.
 */
export async function readPageText(rawUrl, { maxChars = MAX_TEXT_CHARS, describe = false, ...opts } = {}) {
  const page = await fetchPage(rawUrl, opts);
  const isHtml = /html/i.test(page.type);
  let text = isHtml ? htmlToText(page.body) : page.body.trim();
  let truncated = page.truncated || (isHtml && page.body.length > MAX_HTML_CHARS);
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  const meta = describe && isHtml && page.status < 400 ? await pageMeta(page.body.slice(0, MAX_HTML_CHARS), page.url, opts.resolver ?? dnsLookup) : {};
  return { status: page.status, url: page.url, type: page.type, text, truncated, ...meta };
}

/** The MCP tool body: `{ isError, text }`, same shape server.mjs's other tools return. */
export async function webFetchTool(args, opts) {
  const url = String(args?.url ?? "").trim();
  if (!url) return { isError: true, text: "url is required" };
  try {
    const page = await readPageText(url, { ...opts, describe: true });
    const head = `URL: ${page.url}\nStatus: ${page.status}\nContent-Type: ${page.type}${page.title ? `\nTitle: ${page.title}` : ""}${page.picture ? `\nMain picture: ${page.picture}` : ""}${page.truncated ? "\n[truncated]" : ""}`;
    return { isError: page.status >= 400, text: `${head}\n\n${page.text}` };
  } catch (e) {
    return { isError: true, text: e instanceof BlockedTargetError ? `refused: ${e.message}` : String(e.message || e) };
  }
}
