// `fetchPage(url) -> { url, text }`: the one function the watch engine reads the web through.
//
// It is the web reader's own fetch (`packages/websearch-mcp/web-fetch.mjs`, LOR-523), so a watch
// is held to exactly the policy `web_fetch` is: http(s) only, public addresses only judged on
// the address the socket really connects to, every redirect hop judged again, no credentials or
// cookies, a 15 s timeout and a 2 MiB cap. There is no second guard here on purpose. What this
// file adds is what a watch needs and the reader does not: a non-2xx answer is an error (the
// reader hands the status back), every failure is reduced to a fixed sentence (`failure.mjs`), and the page becomes flat text capped for the parsers.
import { fetchPage as readPage, htmlToText } from "@assistant/websearch-mcp/web-fetch.mjs";
import { BlockedTargetError } from "@assistant/websearch-mcp/url-guard.mjs";
import { classifyFailure, FetchFailure } from "./failure.mjs";

export const MAX_TEXT_CHARS = 64 * 1024;

/** @param {string} url @param {object} [opts] test hooks of the shared fetch (`transport`, `resolver`, ...) */
export async function fetchPage(url, opts = {}) {
  let page;
  try {
    page = await readPage(url, opts);
  } catch (error) {
    throw classifyFailure(error, { isBlocked: (e) => e instanceof BlockedTargetError });
  }
  if (page.status < 200 || page.status >= 300) throw new FetchFailure("http", `the page answered HTTP ${Number(page.status)}`, Number(page.status));
  const isMarkup = /html|xml/i.test(page.type) || /^\s*</.test(page.body);
  // The reader decodes numeric and the common named entities but not `&euro;` and `&pound;`,
  // which are how many shops write a price; without these two a `price_below` watch on such a
  // page would never see a currency sign. Plain literal replacements, linear.
  const body = isMarkup ? page.body.replaceAll("&euro;", "€").replaceAll("&pound;", "£") : page.body;
  return { url: page.url, text: (isMarkup ? htmlToText(body) : body).slice(0, MAX_TEXT_CHARS) };
}
