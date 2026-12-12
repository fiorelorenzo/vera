import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { fetchPage, MAX_TEXT_CHARS } from "./fetch-page.mjs";
import { findPrices, normalizeText } from "./watch.mjs";

// Parsing hostile pages end to end: the shared HTML reduction plus the watch's own price scan.
const seconds = async (fn) => { const t = process.hrtime.bigint(); const r = await fn(); return { r, s: Number(process.hrtime.bigint() - t) / 1e9 }; };
const publicResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const serve = (body) => ({
  "http:": (url, options, onResponse) => {
    const req = new EventEmitter();
    req.end = () => options.lookup(url.hostname, {}, () => {
      const res = Readable.from([Buffer.from(body)]);
      res.statusCode = 200;
      res.headers = { "content-type": "text/html" };
      onResponse(res);
    });
    return req;
  },
});

test("hostile 2 MB pages are read and priced in linear time, and the text is capped", async () => {
  for (const hostile of ["<".repeat(2e6), "<!--".repeat(5e5), "<script>".repeat(2.5e5), "<a ".repeat(7e5), "x".repeat(2e6), "1".repeat(2e6), "1.111".repeat(4e5), "$1 ".repeat(7e5)]) {
    const { r, s } = await seconds(async () => {
      const page = await fetchPage("http://hostile.example/", { transport: serve(hostile), resolver: publicResolver });
      findPrices(normalizeText(page.text));
      return page;
    });
    assert.ok(s < 2, `took ${s}s for ${hostile.slice(0, 8)}`);
    assert.ok(r.text.length <= MAX_TEXT_CHARS);
  }
});

test("a long digit run yields no price", () => {
  assert.deepEqual(findPrices("1".repeat(2e6)), []);
});
