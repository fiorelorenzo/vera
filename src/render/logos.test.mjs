// LOR-785: where a logo may come from and what a fetch may do. A real HTTP server on loopback stands in for every site and every
// connector; the address policy is not bypassed: the resolver is injected, the transport (`https.request`'s stand-in) first asks the
// request's own `lookup` (what the socket does) and only then reaches the stand-in server, so a refusal shows as "the server saw nothing".
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { checkImage, registrableDomain, createLogos, decodeDataUri, MAX_LOGO_BYTES, pageIcons, pickIcons, sameSite, sniffImage, validSiteHost } from "./logos.mjs";
import { jpeg, png, webp } from "../services/settings/image-fixtures.mjs";

const PUBLIC = async () => [{ address: "93.184.216.34", family: 4 }];
const answering = (...addresses) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

const PLAIN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="currentColor"/></svg>';
const png32 = () => Buffer.concat([png(32, 32), Buffer.from("tail")]);
const gif = (width, height) => {
  const b = Buffer.alloc(13);
  b.write("GIF89a", 0, "latin1");
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
};
const ico = () => Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 4, 0, 0, 0, 22, 0, 0, 0, 1, 2, 3, 4]);

/**
 * `routes`: `"host/path"` to `{ status?, type?, body, headers?, chunked? }` or a function of the request. `seen` lists every request
 * that reached the server as `"host/path"`, in order: the log of everything that left for a logo.
 */
async function stage(t, routes, { resolveHost = PUBLIC, timeoutMs, now } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const key = `${req.headers.host}${req.url}`;
    seen.push(key);
    assert.equal(req.headers.cookie, undefined, "no cookie goes with a logo request");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.referer, undefined);
    const route = routes[key];
    if (route === undefined) return res.writeHead(404).end();
    const r = typeof route === "function" ? route(req, res) : route;
    if (r === undefined) return undefined;
    const headers = { ...(r.type === undefined ? {} : { "content-type": r.type }), ...(r.headers ?? {}) };
    res.writeHead(r.status ?? 200, headers);
    if (r.chunked) {
      res.write(r.body.subarray(0, 1024));
      setTimeout(() => res.end(r.body.subarray(1024)), 5);
      return undefined;
    }
    return res.end(r.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  const port = server.address().port;
  const lookups = [];
  const transport = (url, opts, cb) => {
    lookups.push(url.hostname);
    const req = http.request({ host: "127.0.0.1", port, path: url.pathname + url.search, method: opts.method, headers: { ...opts.headers, host: url.host }, signal: opts.signal, agent: false, lookup: undefined }, cb);
    // The real socket asks `lookup` before it connects and never connects when it errs: so does the stand-in.
    const end = req.end.bind(req);
    req.end = (...args) => {
      opts.lookup(url.hostname, { all: true }, (err) => (err ? req.destroy(err) : end(...args)));
      return req;
    };
    return req;
  };
  const logos = createLogos({ resolveHost, transport, ...(timeoutMs ? { timeoutMs } : {}), ...(now ? { now } : {}) });
  return { logos, seen, lookups };
}

test("a logo is an image by its own bytes: the six types, nothing else", () => {
  assert.equal(sniffImage(png(16, 16)), "image/png");
  assert.equal(sniffImage(jpeg(16, 16)), "image/jpeg");
  assert.equal(sniffImage(gif(16, 16)), "image/gif");
  assert.equal(sniffImage(webp("VP8X", 16, 16)), "image/webp");
  assert.equal(sniffImage(ico()), "image/x-icon");
  assert.equal(sniffImage(Buffer.from(PLAIN_SVG)), "image/svg+xml");
  assert.equal(sniffImage(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')), "image/svg+xml");
  for (const not of ["<html><svg></svg></html>", "GIF", "MZ\u0090\u0000", "", "<script>alert(1)</script>"]) assert.equal(sniffImage(Buffer.from(not)), null, not);
});

test("a raster too big in pixels, an SVG that is not a plain drawing and a body over the cap are not logos", () => {
  assert.ok(checkImage(png(64, 64)));
  assert.equal(checkImage(png(5000, 5000)), null, "a small file can decode to a huge picture");
  assert.equal(checkImage(jpeg(4000, 10)), null);
  assert.equal(checkImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
  assert.equal(checkImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>')), null);
  assert.equal(checkImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://other.example/x.png"/></svg>')), null, "it points outside itself");
  assert.equal(checkImage(Buffer.concat([png(16, 16), Buffer.alloc(MAX_LOGO_BYTES)])), null);
});

test("a site's host: a lower-case DNS name of two labels or more, never an address or a name of this machine", () => {
  for (const ok of ["example.com", "app.example.co.uk", "xn--bcher-kva.example", "a-b.example.org"]) assert.equal(validSiteHost(ok), true, ok);
  for (const bad of ["localhost", "127.0.0.1", "10.0.0.1", "[::1]", "::1", "example", "Example.com", "exa mple.com", "example.com/x", "example.com:8443", "", null, 5, "a".repeat(260) + ".com", "1.2.3.4"]) assert.equal(validSiteHost(bad), false, String(bad));
});

test("one site is the host, its www, or a subdomain of it; a sibling or a look-alike is another site", () => {
  assert.equal(sameSite("example.com", "www.example.com"), true);
  assert.equal(sameSite("static.example.com", "example.com"), true);
  assert.equal(sameSite("example.com", "static.example.com"), true);
  assert.equal(sameSite("cdn.example.com", "app.example.com"), false);
  assert.equal(sameSite("evilexample.com", "example.com"), false);
  assert.equal(sameSite("example.com.evil.test", "example.com"), false);
  assert.equal(sameSite("com", "example.com"), false);
});

test("the site includes its registrable domain by the public suffix list, and never a suffix", () => {
  assert.equal(registrableDomain("mcp.linear.app"), "linear.app");
  assert.equal(registrableDomain("a.b.foo.co.uk"), "foo.co.uk");
  assert.equal(registrableDomain("co.uk"), null);
  assert.equal(registrableDomain("foo.github.io"), "foo.github.io");
  assert.equal(sameSite("mcp.linear.app", "linear.app"), true);
  assert.equal(sameSite("foo.co.uk", "co.uk"), false);
  assert.equal(sameSite("a.foo.co.uk", "foo.co.uk"), true);
  assert.equal(sameSite("one.github.io", "github.io"), false);
});

test("a connector on a subdomain with no icon of its own gets its registrable domain's, then its www's; a public suffix is never asked", async (t) => {
  const none = { status: 404, body: Buffer.alloc(0) };
  let c = await stage(t, { "mcp.example.com/": none, "mcp.example.com/favicon.ico": none, "example.com/": { type: "text/html", body: Buffer.from('<link rel="icon" href="/i.png">') }, "example.com/i.png": { type: "image/png", body: png32() } });
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp" })).type, "image/png");
  assert.deepEqual(c.seen, ["mcp.example.com/", "mcp.example.com/favicon.ico", "example.com/", "example.com/i.png"]);

  c = await stage(t, { "www.example.com/favicon.ico": { type: "image/png", body: png32() } });
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp" })).type, "image/png", "the www of the registrable domain");

  c = await stage(t, { "co.uk/favicon.ico": { type: "image/png", body: png32() }, "www.co.uk/favicon.ico": { type: "image/png", body: png32() } });
  assert.equal(await c.logos.connector({ url: "https://mcp.foo.co.uk/mcp" }), null);
  assert.ok(!c.seen.some((s) => s.startsWith("co.uk") || s.startsWith("www.co.uk")), c.seen.join(","));
  assert.ok(c.seen.some((s) => s.startsWith("foo.co.uk/")), "foo.co.uk is the registrable domain");
});

test("a connector's registrable-domain lookup still refuses a redirect off the site", async (t) => {
  const none = { status: 404, body: Buffer.alloc(0) };
  const c = await stage(t, { "mcp.example.com/": none, "mcp.example.com/favicon.ico": none, "example.com/": { status: 302, headers: { location: "https://other.example.net/x.png" }, body: Buffer.alloc(0) }, "other.example.net/x.png": { type: "image/png", body: png32() } });
  assert.equal(await c.logos.connector({ url: "https://mcp.example.com/mcp" }), null);
  assert.ok(!c.seen.some((s) => s.startsWith("other.example.net")), c.seen.join(","));
});

test("a page's icons, best first: a drawing, then the largest raster, never a mask icon", () => {
  const html = `<head>
    <link rel="mask-icon" href="/pin.svg">
    <link rel="icon" href="/16.png" sizes="16x16" type="image/png">
    <link rel="shortcut icon" href="/favicon.ico">
    <link rel='apple-touch-icon' sizes='180x180' href='/touch.png'>
    <link rel="icon" type="image/svg+xml" href="/mark.svg">
    <link rel="stylesheet" href="/style.css">
    <link rel="icon" href="/huge.png" sizes="2048x2048">
  </head>`;
  assert.deepEqual(pageIcons(html, "https://example.com/").map((i) => i.href), ["https://example.com/mark.svg", "https://example.com/touch.png", "https://example.com/favicon.ico", "https://example.com/16.png", "https://example.com/huge.png"]);
});

test("an icon a server declares: the light one before the dark, a drawing first, a malformed entry skipped", () => {
  assert.deepEqual(
    pickIcons([null, 5, { src: "" }, { src: "https://m.example.com/dark.png", sizes: ["64x64"], theme: "dark" }, { src: "https://m.example.com/light.png", sizes: ["64x64"], theme: "light" }, { src: "https://m.example.com/mark.svg", mimeType: "image/svg+xml" }]).map((i) => i.src),
    ["https://m.example.com/mark.svg", "https://m.example.com/light.png", "https://m.example.com/dark.png"],
  );
  assert.deepEqual(pickIcons("nope"), []);
});

test("a data: address is decoded here, bounded", () => {
  assert.equal(decodeDataUri(`data:image/svg+xml;base64,${Buffer.from(PLAIN_SVG).toString("base64")}`).toString(), PLAIN_SVG);
  assert.equal(decodeDataUri(`data:image/svg+xml,${encodeURIComponent(PLAIN_SVG)}`).toString(), PLAIN_SVG);
  assert.equal(decodeDataUri(`data:image/png;base64,${"A".repeat(MAX_LOGO_BYTES * 2)}`), null);
  assert.equal(decodeDataUri("https://example.com/x.png"), null);
});

// ---- the address policy ----------------------------------------------------------------------------------------------------------

for (const [what, addresses] of [
  ["loopback", ["127.0.0.1"]],
  ["a private range", ["10.1.2.3"]],
  ["the cloud metadata address", ["169.254.169.254"]],
  ["the tailnet", ["100.100.100.100"]],
  ["IPv6 loopback", ["::1"]],
  ["IPv6 link-local", ["fe80::1"]],
  ["IPv6 unique-local", ["fd7a:115c:a1e0::1"]],
  ["an IPv4 address in IPv6 clothes", ["::ffff:10.0.0.5"]],
  ["one private answer among public ones", ["93.184.216.34", "192.168.1.10"]],
]) {
  test(`a site whose name resolves to ${what} is refused after the lookup: nothing reaches it`, async (t) => {
    const { logos, seen } = await stage(t, { "internal.example.com/": { type: "text/html", body: Buffer.from('<link rel="icon" href="/x.png">') }, "internal.example.com/favicon.ico": { type: "image/png", body: png32() } }, { resolveHost: answering(...addresses) });
    assert.equal(await logos.site("internal.example.com"), null);
    assert.deepEqual(seen, [], "the server was never asked");
  });

  test(`a connector whose name resolves to ${what} gets no logo from its host and never a request`, async (t) => {
    const { logos, seen } = await stage(t, { "mcp.example.com/favicon.ico": { type: "image/png", body: png32() } }, { resolveHost: answering(...addresses) });
    assert.equal(await logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => ({ icons: [{ src: "https://mcp.example.com/i.png" }] }) }), null);
    assert.deepEqual(seen, []);
  });
}

test("an address, a name of this machine and a plain http address are never looked up", async (t) => {
  const { logos, seen, lookups } = await stage(t, {});
  for (const host of ["127.0.0.1", "localhost", "10.0.0.1", "169.254.169.254", "[::1]"]) assert.equal(await logos.site(host), null, host);
  for (const url of ["https://127.0.0.1/mcp", "https://localhost/mcp", "http://mcp.example.com/mcp", "https://[::1]/mcp", "not a url"]) assert.equal(await logos.connector({ url }), null, url);
  assert.deepEqual([seen, lookups], [[], []]);
});

test("the real transport refuses a private answer too: the socket is never opened", async () => {
  const logos = createLogos({ resolveHost: answering("10.0.0.7"), timeoutMs: 2000 });
  const started = Date.now();
  assert.equal(await logos.site("internal.example.com"), null);
  assert.ok(Date.now() - started < 1500, "refused by the lookup, not by waiting for a connection");
});

test("a redirect is judged again: to a private address, to another site, or off https it ends the lookup", async (t) => {
  const redirect = (location) => ({ status: 302, headers: { location }, body: Buffer.alloc(0) });
  for (const location of ["https://169.254.169.254/latest/meta-data/icon.png", "https://10.0.0.1/x.png", "https://other.example.net/x.png", "http://example.com/favicon.ico", "https://localhost/x.png"]) {
    const { logos, seen } = await stage(t, { "example.com/": { status: 404, body: Buffer.alloc(0) }, "example.com/favicon.ico": redirect(location), "other.example.net/x.png": { type: "image/png", body: png32() } });
    assert.equal(await logos.site("example.com"), null, location);
    assert.ok(!seen.some((s) => s.startsWith("other.example.net") || s.startsWith("169.") || s.startsWith("10.")), `${location}: ${seen.join(",")}`);
  }
});

test("a redirect to the www of the same site is followed", async (t) => {
  const { logos, seen } = await stage(t, { "example.com/": { status: 301, headers: { location: "https://www.example.com/" }, body: Buffer.alloc(0) }, "www.example.com/": { type: "text/html", body: Buffer.from('<link rel="icon" href="/logo.png">') }, "www.example.com/logo.png": { type: "image/png", body: png32() } });
  assert.equal((await logos.site("example.com")).type, "image/png");
  assert.deepEqual(seen, ["example.com/", "www.example.com/", "www.example.com/logo.png"]);
});

test("a redirect loop ends", async (t) => {
  const { logos, seen } = await stage(t, { "example.com/": { status: 302, headers: { location: "/" }, body: Buffer.alloc(0) }, "example.com/favicon.ico": { status: 302, headers: { location: "/favicon.ico" }, body: Buffer.alloc(0) } });
  assert.equal(await logos.site("example.com"), null);
  assert.ok(seen.length <= 10);
});

// ---- the cap on size, time and type ----------------------------------------------------------------------------------------------

test("a body over the cap is refused, declared or not, and the next source is tried", async (t) => {
  const big = Buffer.concat([png(32, 32), Buffer.alloc(MAX_LOGO_BYTES + 10)]);
  const { logos, seen } = await stage(t, { "example.com/": { type: "text/html", body: Buffer.from('<link rel="icon" href="/declared.png"><link rel="icon" href="/chunked.png" sizes="16x16">') }, "example.com/declared.png": { type: "image/png", body: big }, "example.com/chunked.png": { type: "image/png", body: big, chunked: true, headers: {} }, "example.com/favicon.ico": { type: "image/png", body: png32() } });
  const logo = await logos.site("example.com");
  assert.equal(logo.bytes.length, png32().length, "the small favicon, not a truncated big one");
  assert.deepEqual(seen, ["example.com/", "example.com/declared.png", "example.com/chunked.png", "example.com/favicon.ico"]);
});

test("only an image comes out: html, json, octet-stream and a lying label are refused", async (t) => {
  const cases = [
    { type: "text/html", body: Buffer.from("<html>not found, but 200</html>") },
    { type: "application/json", body: Buffer.from("{}") },
    { type: "application/octet-stream", body: png32() },
    { type: "image/png", body: Buffer.from("<html>an error page labelled as a picture</html>") },
    { type: "image/png", body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>') },
    { type: "image/svg+xml", body: Buffer.from("<html></html>") },
    { type: "image/png", body: png32(), headers: { "content-encoding": "gzip" } },
    { status: 500, type: "image/png", body: png32() },
    { type: undefined, body: png32() },
  ];
  for (const route of cases) {
    const { logos } = await stage(t, { "example.com/": { status: 404, body: Buffer.alloc(0) }, "example.com/favicon.ico": route });
    assert.equal(await logos.site("example.com"), null, JSON.stringify({ ...route, body: String(route.body).slice(0, 20) }));
  }
});

test("the type served is what the bytes are, not what the sender called them", async (t) => {
  const { logos } = await stage(t, { "example.com/": { status: 404, body: Buffer.alloc(0) }, "example.com/favicon.ico": { type: "image/x-icon", body: png32() } });
  assert.equal((await logos.site("example.com")).type, "image/png");
  const vnd = await stage(t, { "example.com/": { status: 404, body: Buffer.alloc(0) }, "example.com/favicon.ico": { type: "image/vnd.microsoft.icon; charset=binary", body: ico() } });
  assert.equal((await vnd.logos.site("example.com")).type, "image/x-icon");
});

test("a server that never answers is given up on in time", async (t) => {
  const { logos } = await stage(t, { "example.com/": () => undefined, "example.com/favicon.ico": () => undefined }, { timeoutMs: 120 });
  const started = Date.now();
  assert.equal(await logos.site("example.com"), null);
  assert.ok(Date.now() - started < 3000);
});

// ---- the order ---------------------------------------------------------------------------------------------------------------------

test("a site: the page's own icon first, then what its front page declares, then /favicon.ico", async (t) => {
  const svg = { type: "image/svg+xml", body: Buffer.from(PLAIN_SVG) };
  const page = { type: "text/html; charset=utf-8", body: Buffer.from('<link rel="icon" href="/mark.svg" type="image/svg+xml">') };

  let { logos, seen } = await stage(t, { "example.com/open.png": { type: "image/png", body: png32() }, "example.com/": page, "example.com/mark.svg": svg, "example.com/favicon.ico": { type: "image/png", body: png32() } });
  assert.equal((await logos.site("example.com", { hint: "https://example.com/open.png" })).type, "image/png");
  assert.deepEqual(seen, ["example.com/open.png"], "the open page's icon answered: nothing else was asked");

  ({ logos, seen } = await stage(t, { "example.com/": page, "example.com/mark.svg": svg, "example.com/favicon.ico": { type: "image/png", body: png32() } }));
  assert.equal((await logos.site("example.com")).type, "image/svg+xml");
  assert.deepEqual(seen, ["example.com/", "example.com/mark.svg"]);

  ({ logos, seen } = await stage(t, { "example.com/": { type: "text/html", body: Buffer.from("<html>no icon declared</html>") }, "example.com/favicon.ico": { type: "image/x-icon", body: ico() } }));
  assert.equal((await logos.site("example.com")).type, "image/x-icon");
  assert.deepEqual(seen, ["example.com/", "example.com/favicon.ico"]);

  ({ logos, seen } = await stage(t, { "example.com/": { type: "text/html", body: Buffer.from("x") } }));
  assert.equal(await logos.site("example.com"), null, "nothing anywhere: no logo, so the page draws the letter mark");
});

test("a page icon that does not work falls through to the next one and then the favicon", async (t) => {
  const { logos, seen } = await stage(t, { "example.com/": { type: "text/html", body: Buffer.from('<link rel="icon" href="/a.svg" type="image/svg+xml"><link rel="icon" href="/b.png" sizes="64x64">') }, "example.com/a.svg": { status: 404, body: Buffer.alloc(0) }, "example.com/b.png": { type: "text/html", body: Buffer.from("no") }, "example.com/favicon.ico": { type: "image/png", body: png32() } });
  assert.equal((await logos.site("example.com")).type, "image/png");
  assert.deepEqual(seen, ["example.com/", "example.com/a.svg", "example.com/b.png", "example.com/favicon.ico"]);
});

test("no request leaves for a host that is not the site: a hint or a page icon on another host is never fetched", async (t) => {
  const { logos, seen, lookups } = await stage(t, {
    "example.com/": { type: "text/html", body: Buffer.from('<link rel="icon" href="https://tracker.example.net/pixel.png"><link rel="icon" href="//cdn.example.org/i.png" sizes="32x32"><link rel="icon" href="https://example.com.evil.test/i.png" sizes="64x64">') },
    "example.com/favicon.ico": { type: "image/png", body: png32() },
  });
  assert.equal((await logos.site("example.com", { hint: "https://tracker.example.net/hint.png" })).type, "image/png");
  assert.deepEqual([...new Set(lookups)], ["example.com"]);
  assert.deepEqual(seen, ["example.com/", "example.com/favicon.ico"]);
});

test("a connector: the product's own logo first, with no request at all", async () => {
  const own = { type: "image/svg+xml", bytes: Buffer.from(PLAIN_SVG) };
  const logos = createLogos({ resolveHost: PUBLIC, transport: () => assert.fail("no request"), catalog: async ({ url }) => (url.includes("mcp.example.com") ? own : null) });
  assert.equal(await logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => assert.fail("not probed") }), own);
});

test("a connector: the icon its server declares, then its host's favicon", async (t) => {
  const svg = Buffer.from(PLAIN_SVG);
  const routes = { "mcp.example.com/server.svg": { type: "image/svg+xml", body: svg }, "mcp.example.com/": { status: 404, body: Buffer.alloc(0) }, "mcp.example.com/favicon.ico": { type: "image/png", body: png32() } };

  let c = await stage(t, routes);
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => ({ icons: [{ src: "https://mcp.example.com/server.svg", mimeType: "image/svg+xml" }] }) })).type, "image/svg+xml");
  assert.deepEqual(c.seen, ["mcp.example.com/server.svg"], "the declared icon answered: the favicon was not asked for");

  c = await stage(t, routes);
  const inline = `data:image/svg+xml;base64,${svg.toString("base64")}`;
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => ({ icons: [{ src: inline }] }) })).type, "image/svg+xml");
  assert.deepEqual(c.seen, [], "an icon the server inlines costs no request");

  c = await stage(t, routes);
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => ({ icons: [{ src: "https://cdn.example.net/hosted-elsewhere.png" }, { src: "https://169.254.169.254/icon.png" }, { src: "javascript:alert(1)" }, { src: "file:///etc/passwd" }] }) })).type, "image/png");
  assert.deepEqual(c.seen, ["mcp.example.com/", "mcp.example.com/favicon.ico"], "a declared icon on another host is not fetched: the host's favicon answers");
  assert.deepEqual([...new Set(c.lookups)], ["mcp.example.com"]);

  c = await stage(t, routes);
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => null })).type, "image/png", "a server that declares nothing, or cannot be asked");
  c = await stage(t, routes);
  assert.equal((await c.logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => assert.fail("boom") })).type, "image/png", "a probe that throws is a server that declared nothing");

  c = await stage(t, {});
  assert.equal(await c.logos.connector({ url: "https://mcp.example.com/mcp" }), null, "nothing anywhere");
});

test("a declared icon that is not an image or not a plain drawing falls through", async (t) => {
  const { logos, seen } = await stage(t, { "mcp.example.com/bad.svg": { type: "image/svg+xml", body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>') }, "mcp.example.com/page": { type: "text/html", body: Buffer.from("<html/>") }, "mcp.example.com/": { status: 404, body: Buffer.alloc(0) }, "mcp.example.com/favicon.ico": { type: "image/png", body: png32() } });
  const logo = await logos.connector({ url: "https://mcp.example.com/mcp", probe: async () => ({ icons: [{ src: "https://mcp.example.com/bad.svg", mimeType: "image/svg+xml" }, { src: "https://mcp.example.com/page", sizes: ["16x16"] }] }) });
  assert.equal(logo.type, "image/png");
  assert.deepEqual(seen, ["mcp.example.com/bad.svg", "mcp.example.com/page", "mcp.example.com/", "mcp.example.com/favicon.ico"]);
});

// ---- the cache ---------------------------------------------------------------------------------------------------------------------

test("a site is fetched once and remembered by host, a miss for less time, and two asks at once share one lookup", async (t) => {
  let clock = 1_000_000;
  const { logos, seen } = await stage(t, { "example.com/": { status: 404, body: Buffer.alloc(0) }, "example.com/favicon.ico": { type: "image/png", body: png32() }, "none.example.org/": { status: 404, body: Buffer.alloc(0) } }, { now: () => clock });
  const [a, b] = await Promise.all([logos.site("example.com"), logos.site("example.com")]);
  assert.equal(a, b);
  assert.equal(seen.length, 2, "one lookup (the page, then the favicon) for two askers");
  await logos.site("example.com");
  assert.equal(seen.length, 2, "remembered");

  assert.equal(await logos.site("none.example.org"), null);
  const afterMiss = seen.length;
  assert.equal(await logos.site("none.example.org"), null);
  assert.equal(seen.length, afterMiss, "a miss is remembered too, so a site with no icon is not asked for again at every row");

  clock += 61 * 60 * 1000;
  await logos.site("none.example.org");
  assert.ok(seen.length > afterMiss, "a miss is tried again after an hour");
  const before = seen.length;
  await logos.site("example.com");
  assert.equal(seen.length, before, "a hit is kept for a day");
  clock += 24 * 60 * 60 * 1000;
  await logos.site("example.com");
  assert.ok(seen.length > before);
});
