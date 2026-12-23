import { test } from "node:test";
import assert from "node:assert/strict";
import http, { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import sharp from "sharp";
import { isPublicAddress, parseTarget, BlockedTargetError } from "./url-guard.mjs";
import { fetchPage, webFetchTool, htmlToText, MAX_HTML_CHARS, MAX_PICTURE_BYTES } from "./web-fetch.mjs";

const PUBLIC_IP = "93.184.216.34";

// --- address policy -------------------------------------------------------------------------

test("addresses that must never be reachable are refused", () => {
  const refused = [
    "127.0.0.1", "127.255.255.254", "0.0.0.0", "::1", "::",
    "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "100.64.0.1", "100.100.100.100", "100.127.255.255", // tailnet CGNAT
    "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12:4843:cd96:6200:1", // tailnet ULA
    "fc00::1", "169.254.169.254", "169.254.0.1", "fe80::1", "fe80::abcd:1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:100.64.0.1", "::ffff:10.0.0.1",
    "64:ff9b::7f00:1", "2002:7f00:1::1", "224.0.0.1", "255.255.255.255", "198.18.0.1",
  ];
  for (const a of refused) assert.equal(isPublicAddress(a), false, a);
});

test("public addresses and the range edges next to blocked ranges are allowed", () => {
  for (const a of ["93.184.216.34", "8.8.8.8", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "169.253.0.1", "126.255.255.255", "128.0.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPublicAddress(a), true, a);
  }
});

test("IP literal spellings collapse to the address they mean and are refused", () => {
  const spellings = [
    "http://2130706433/", // decimal
    "http://0177.0.0.1/", // octal
    "http://0x7f.0.0.1/", // hex
    "http://0x7f000001/", // hex, whole
    "http://127.1/", // short form
    "http://[::1]:8320/mcp",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[fd7a:115c:a1e0::1]/",
    "http://[fe80::1]/",
    "http://100.100.100.100/",
    "http://1.1.1.1.1/" , // not an IPv4: URL rejects it outright
    "http://169.254.169.254/latest/meta-data/",
    "http://2852039166/", // 169.254.169.254 in decimal
    "http://192.168.1.1/",
  ];
  for (const u of spellings) assert.throws(() => parseTarget(u), BlockedTargetError, u);
});

test("localhost names, userinfo tricks and foreign schemes are refused", () => {
  for (const u of [
    "http://localhost/", "http://LOCALHOST:8320/", "http://localhost./", "http://localhost../", "http://api.localhost/", "http://a.b.localhost:80/x",
    "http://example.com@127.0.0.1/", "http://127.0.0.1@example.com/", "http://user:pw@example.com/",
    "file:///etc/passwd", "ftp://example.com/", "gopher://example.com/", "javascript:alert(1)", "data:text/plain,hi", "ws://example.com/",
    "not a url", "", "//example.com/",
  ]) {
    assert.throws(() => parseTarget(u), BlockedTargetError, u);
  }
});

test("a backslash or encoded dot cannot move the host out from under the check", () => {
  // The WHATWG parser reads `\` as `/`, so the host here is 127.0.0.1, not example.com.
  assert.throws(() => parseTarget("http://127.0.0.1\\@example.com/"), BlockedTargetError);
  assert.equal(parseTarget("http://example.com\\@127.0.0.1/").host, "example.com");
});

test("a normal public URL passes and DNS names are flagged for resolution", () => {
  const t = parseTarget("https://Example.COM./path?q=1");
  assert.equal(t.host, "example.com");
  assert.equal(t.literal, null);
  assert.equal(parseTarget(`http://${PUBLIC_IP}/`).literal, PUBLIC_IP);
});


// Forms that hide a private IPv4 address inside an IPv6 literal. The URL parser serializes
// ::ffff:127.0.0.1 as [::ffff:7f00:1], so a check that only understands the dotted spelling
// misses it; these must stay refused as direct targets and as redirect locations.
const EMBEDDED_V4_HOSTS = [
  "[::ffff:7f00:1]", "[::ffff:127.0.0.1]", "[::ffff:a00:1]", "[::ffff:a9fe:a9fe]", "[0:0:0:0:0:ffff:7f00:1]",
  "[::127.0.0.1]", "[64:ff9b::7f00:1]", "[64:ff9b:1::7f00:1]", "[2002:7f00:1::]", "[2002:a9fe:a9fe::1]",
  "[2001::7f00:1]", "[100::1]", "[fe80::1%25eth0]", "0.0.0.0", "0", "0x7f.1",
];

// --- fetching: fake transport for public hops, real server for the forbidden target -----------

// A transport that behaves like http.request for what matters here: the `lookup` option is
// consulted once per connection, the connection goes to what it returned, and `connections`
// records that address. `plan(url)` returns { status, headers, body }.
function fakeTransport(plan, connections = []) {
  return function request(url, options, onResponse) {
    const req = new EventEmitter();
    req.end = () => {
      options.lookup(url.hostname, {}, (err, address) => {
        if (err) return req.emit("error", err);
        connections.push(address);
        const { status = 200, headers = { "content-type": "text/plain" }, body = "" } = plan(url.href);
        const res = Readable.from([Buffer.from(body)]);
        res.statusCode = status;
        res.headers = headers;
        onResponse(res);
      });
    };
    return req;
  };
}
const publicResolver = async () => [{ address: PUBLIC_IP, family: 4 }];

async function withLoopbackServer(fn) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    res.end("INTERNAL-SECRET");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(server.address().port, hits);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("a real server on 127.0.0.1 is never contacted, by literal, localhost or a name that resolves to it", async () => {
  await withLoopbackServer(async (port, hits) => {
    const loopbackResolver = async () => [{ address: "127.0.0.1", family: 4 }];
    for (const u of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://2130706433:${port}/`]) {
      await assert.rejects(fetchPage(u), BlockedTargetError, u);
    }
    // A public-looking name whose DNS answer is loopback goes through the real transport.
    await assert.rejects(fetchPage(`http://rebind.example:${port}/`, { resolver: loopbackResolver }), BlockedTargetError);
    assert.deepEqual(hits, []);
  });
});

test("embedded-IPv4 and special-purpose IPv6 forms are refused as direct targets and never reach a real loopback server", async () => {
  await withLoopbackServer(async (port, hits) => {
    for (const host of EMBEDDED_V4_HOSTS) {
      await assert.rejects(fetchPage(`http://${host}:${port}/`), BlockedTargetError, host);
    }
    assert.deepEqual(hits, []);
  });
});

test("the same forms are refused as redirect locations", async () => {
  await withLoopbackServer(async (port, hits) => {
    for (const host of EMBEDDED_V4_HOSTS) {
      const connections = [];
      const transport = fakeTransport(
        (u) => (u === "http://start.example/" ? { status: 302, headers: { location: `http://${host}:${port}/x` } } : { body: "REACHED" }),
        connections,
      );
      await assert.rejects(fetchPage("http://start.example/", { transport: { "http:": transport }, resolver: publicResolver }), BlockedTargetError, host);
      assert.deepEqual(connections, [PUBLIC_IP], host);
    }
    assert.deepEqual(hits, []);
  });
});

test("a redirect into loopback, tailnet, metadata or a foreign scheme is refused and never followed", async () => {
  await withLoopbackServer(async (port, hits) => {
    for (const location of [
      `http://127.0.0.1:${port}/admin`, `http://localhost:${port}/`, "http://100.100.100.100/", "http://[fd7a:115c:a1e0::1]/",
      "http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/", "file:///etc/passwd", "//127.0.0.1/", `/\\127.0.0.1:${port}`,
    ]) {
      const connections = [];
      const transport = fakeTransport(
        (u) => (u === "http://start.example/" ? { status: 302, headers: { location } } : { body: "REACHED" }),
        connections,
      );
      await assert.rejects(fetchPage("http://start.example/", { transport: { "http:": transport }, resolver: publicResolver }), BlockedTargetError, location);
      assert.deepEqual(connections, [PUBLIC_IP], `only the first hop connects: ${location}`);
    }
    assert.deepEqual(hits, []);
  });
});

test("a redirect to a name that resolves privately is refused at that hop", async () => {
  const resolver = async (host) => [{ address: host === "inner.example" ? "10.0.0.7" : PUBLIC_IP, family: 4 }];
  const transport = fakeTransport((u) => (u.startsWith("http://start") ? { status: 301, headers: { location: "http://inner.example/" } } : { body: "no" }));
  await assert.rejects(fetchPage("http://start.example/", { transport: { "http:": transport }, resolver }), /inner\.example resolves to 10\.0\.0\.7/);
});

test("a public redirect chain is followed with relative Locations", async () => {
  const transport = fakeTransport((u) => {
    if (u.endsWith("/a")) return { status: 302, headers: { location: "/b" } };
    if (u.endsWith("/b")) return { status: 307, headers: { location: "https://other.example/c" } };
    return { body: "done" };
  });
  const page = await fetchPage("http://start.example/a", { transport: { "http:": transport, "https:": transport }, resolver: publicResolver });
  assert.equal(page.url, "https://other.example/c");
  assert.equal(page.body, "done");
});

test("a redirect loop stops at the cap", async () => {
  const transport = fakeTransport(() => ({ status: 302, headers: { location: "/again" } }));
  await assert.rejects(fetchPage("http://loop.example/", { transport: { "http:": transport }, resolver: publicResolver, maxRedirects: 3 }), /more than 3 redirects/);
});

test("DNS rebinding: the real client connects once, to the first validated answer; a later private answer is refused", async () => {
  let calls = 0;
  const resolver = async () => {
    calls += 1;
    return [{ address: calls === 1 ? PUBLIC_IP : "127.0.0.1", family: 4 }];
  };
  let connections = 0;
  const listener = createServer((req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("from-listener"));
  listener.on("connection", () => (connections += 1));
  await new Promise((r) => listener.listen(0, "127.0.0.1", r));
  const { port } = listener.address();
  // The real http.request, with one change: whatever the pinned lookup validated (the public
  // address) is swapped for the local listener, so the socket is observable without internet.
  // The client still goes through the pinned lookup itself, in either answer shape.
  const request = (url, options, onResponse) =>
    http.request(url, {
      ...options,
      lookup: (host, o, cb) =>
        options.lookup(host, o, (err, address, family) => {
          if (err) return cb(err);
          if (Array.isArray(address)) return cb(null, address.map((a) => ({ ...a, address: "127.0.0.1" })));
          assert.equal(address, PUBLIC_IP, "the socket is handed the validated address, nothing else");
          cb(null, "127.0.0.1", family);
        }),
    }, onResponse);
  try {
    const page = await fetchPage(`http://rebind.example:${port}/`, { transport: { "http:": request }, resolver });
    assert.equal(page.body, "from-listener");
    assert.equal(calls, 1, "one resolution per hop: no separate check-then-connect lookup");
    assert.equal(connections, 1);
    // The same name now answers privately: refused, and the listener sees no new connection.
    await assert.rejects(fetchPage(`http://rebind.example:${port}/`, { transport: { "http:": request }, resolver }), /resolves to 127\.0\.0\.1/);
    assert.equal(calls, 2);
    assert.equal(connections, 1);
  } finally {
    await new Promise((r) => listener.close(r));
  }
});

test("split DNS answers (public and private together) are refused as a whole", async () => {
  const resolver = async () => [{ address: PUBLIC_IP, family: 4 }, { address: "192.168.0.9", family: 4 }];
  const transport = fakeTransport(() => ({ body: "no" }));
  await assert.rejects(fetchPage("http://split.example/", { transport: { "http:": transport }, resolver }), BlockedTargetError);
});

test("an unresolvable name fails closed", async () => {
  const resolver = async () => { throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); };
  const transport = fakeTransport(() => ({ body: "no" }));
  await assert.rejects(fetchPage("http://nx.example/", { transport: { "http:": transport }, resolver }), /could not resolve nx\.example: ENOTFOUND/);
});

test("the pinned lookup also answers the all:true form node uses for dual-stack connects", async () => {
  const { pinnedLookup } = await import("./url-guard.mjs");
  const lookup = pinnedLookup(async () => [{ address: PUBLIC_IP, family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]);
  const answers = await new Promise((resolve, reject) => lookup("x.example", { all: true }, (e, a) => (e ? reject(e) : resolve(a))));
  assert.equal(answers.length, 2);
});

// --- caps ----------------------------------------------------------------------------------

test("a body over the size cap is cut at the cap and flagged", async () => {
  const transport = fakeTransport(() => ({ body: "x".repeat(5000) }));
  const page = await fetchPage("http://big.example/", { transport: { "http:": transport }, resolver: publicResolver, maxBytes: 1000 });
  assert.equal(page.body.length, 1000);
  assert.equal(page.truncated, true);
});

test("a server that never answers is cut at the deadline", async () => {
  const transport = (url, options) => {
    const req = new EventEmitter();
    req.end = () => options.signal.addEventListener("abort", () => req.emit("error", options.signal.reason));
    return req;
  };
  await assert.rejects(fetchPage("http://slow.example/", { transport: { "http:": transport }, resolver: publicResolver, timeoutMs: 50 }), /timed out after 50ms/);
});

test("non-text responses are not read", async () => {
  const transport = fakeTransport(() => ({ headers: { "content-type": "application/octet-stream" }, body: "\x00\x01" }));
  await assert.rejects(fetchPage("http://bin.example/", { transport: { "http:": transport }, resolver: publicResolver }), /unsupported content type/);
});

// --- tool surface ---------------------------------------------------------------------------

test("web_fetch reports a refusal as a tool error naming the policy, not as a page", async () => {
  const r = await webFetchTool({ url: "http://169.254.169.254/latest/meta-data/" });
  assert.equal(r.isError, true);
  assert.match(r.text, /^refused: address 169\.254\.169\.254 is not a public address/);
  assert.deepEqual(await webFetchTool({}), { isError: true, text: "url is required" });
});

test("web_fetch turns HTML into text and marks an HTTP error status as an error", async () => {
  const html = "<html><head><style>p{}</style><script>evil()</script></head><body><h1>Title</h1><p>a &amp; b</p></body></html>";
  const ok = await webFetchTool({ url: "http://p.example/" }, { transport: { "http:": fakeTransport(() => ({ headers: { "content-type": "text/html; charset=utf-8" }, body: html })) }, resolver: publicResolver });
  assert.equal(ok.isError, false);
  assert.match(ok.text, /Title\na & b$/);
  assert.doesNotMatch(ok.text, /evil|p\{\}/);
  const nf = await webFetchTool({ url: "http://p.example/" }, { transport: { "http:": fakeTransport(() => ({ status: 404, body: "gone" })) }, resolver: publicResolver });
  assert.equal(nf.isError, true);
  assert.match(nf.text, /Status: 404/);
});

test("htmlToText stays linear on hostile markup", () => {
  for (const hostile of ["<script ".repeat(250_000), "<!--".repeat(500_000), "<".repeat(1_000_000), "<style>".repeat(150_000), "<a ".repeat(300_000)]) {
    const t0 = performance.now();
    htmlToText(hostile);
    assert.ok(performance.now() - t0 < 1000, `took ${Math.round(performance.now() - t0)}ms on ${hostile.slice(0, 10)}`);
  }
});

test("htmlToText keeps text around stripped blocks and drops an unterminated one", () => {
  assert.equal(htmlToText("a<script>x()</script>b<style>p{}</STYLE>c<!-- n -->d"), "a b c d");
  assert.equal(htmlToText("keep<script>never closed <b>hidden"), "keep");
  assert.equal(htmlToText("1 < 2 and more"), "1 < 2 and more");
  assert.equal(htmlToText("<div>x</div><div>y</div>"), "x\ny");
});

test("non-ASCII letters whose lowercase is longer do not shift the script/style offsets", () => {
  const pad = "\u0130".repeat(20);
  assert.equal(htmlToText(`<p>${pad}</p><script>var secret=1;</script><p>after</p>`), `${pad}\nafter`);
  assert.equal(htmlToText(`<p>${pad}</p><STYLE>.secret{}</STYLE><p>after</p>`), `${pad}\nafter`);
});

test("web_fetch flags a page whose HTML was cut before conversion", async () => {
  const body = `<p>head</p>${" ".repeat(MAX_HTML_CHARS)}<p>tail</p>`;
  const r = await webFetchTool({ url: "http://p.example/" }, { transport: { "http:": fakeTransport(() => ({ headers: { "content-type": "text/html" }, body })) }, resolver: publicResolver });
  assert.match(r.text, /\[truncated\]/);
  assert.doesNotMatch(r.text, /tail/);
});

test("htmlToText leaves an unknown entity alone and rejects out-of-range code points", () => {
  assert.equal(htmlToText("<p>&bogus; &#x110000; &#65;</p>"), "&bogus; &#x110000; A");
});

// --- title and main picture ------------------------------------------------------------------

/** The header lines `web_fetch` answers for an HTML page at https://example.com/trees/oak, names resolving as `resolver` says. */
async function headerOf(html, { resolver = publicResolver, status = 200 } = {}) {
  const transport = { "https:": fakeTransport(() => ({ status, headers: { "content-type": "text/html" }, body: html })) };
  const r = await webFetchTool({ url: "https://example.com/trees/oak" }, { transport, resolver });
  const header = r.text.split("\n\n")[0];
  return { title: /^Title: (.*)$/m.exec(header)?.[1], picture: /^Main picture: (.*)$/m.exec(header)?.[1] };
}
const og = (content) => `<meta property="og:image" content="${content}">`;
const ld = (value) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

test("web_fetch names the first og:image, resolved against the page, with the page's title", async () => {
  const html = `<head><title>\n  Old &amp; tall\n oaks </title>${og("https://img.example.org/a.jpg?w=1&amp;h=2")}${og("https://img.example.org/b.jpg")}</head>`;
  assert.deepEqual(await headerOf(html), { title: "Old & tall oaks", picture: "https://img.example.org/a.jpg?w=1&h=2" });
  for (const [content, expected] of [["/img/a.jpg", "https://example.com/img/a.jpg"], ["a.jpg", "https://example.com/trees/a.jpg"], ["//cdn.example.org/a.jpg", "https://cdn.example.org/a.jpg"]]) {
    assert.equal((await headerOf(og(content))).picture, expected, content);
  }
});

test("web_fetch takes og:image, then twitter:image, then the JSON-LD image of the page itself", async () => {
  const twitter = '<meta content="/t.jpg" name="twitter:image">';
  const data = ld({ "@graph": [{ "@type": "Article", author: { image: "/face.jpg" }, publisher: { logo: "/logo.png" }, image: [{ "@type": "ImageObject", url: "/ld.jpg" }] }] });
  assert.equal((await headerOf(`${data}${twitter}${og("/o.jpg")}`)).picture, "https://example.com/o.jpg");
  assert.equal((await headerOf(`${data}${twitter}`)).picture, "https://example.com/t.jpg");
  assert.equal((await headerOf(data)).picture, "https://example.com/ld.jpg");
  assert.equal((await headerOf(ld([{ thumbnailUrl: "/thumb.jpg" }]))).picture, "https://example.com/thumb.jpg");
});

test("web_fetch names no picture that is not a public https address, and never asks for one", async () => {
  const refused = [
    "data:image/png;base64,AAAA", "http://img.example.org/a.jpg", "javascript:alert(1)", "https://127.0.0.1/a.jpg",
    "https://[::1]/a.jpg", "https://localhost/a.jpg", "https://100.100.100.100/a.jpg", "https://user:pw@img.example.org/a.jpg",
    `https://img.example.org/${"a".repeat(2000)}.jpg`,
  ];
  for (const content of refused) assert.equal((await headerOf(og(content))).picture, undefined, content.slice(0, 60));
  const resolver = async (host) => [{ address: host === "nas.example" ? "10.0.0.7" : PUBLIC_IP, family: 4 }];
  assert.equal((await headerOf(og("https://nas.example/a.jpg"), { resolver })).picture, undefined);
  assert.equal((await headerOf(`${og("http://img.example.org/a.jpg")}<meta name="twitter:image" content="/t.jpg">`)).picture, "https://example.com/t.jpg");
});

test("web_fetch leaves the lines out of a page that declares nothing, of an error page, and ignores commented or scripted markup", async () => {
  const none = { title: undefined, picture: undefined };
  assert.deepEqual(await headerOf("<p>hello</p>"), none);
  assert.deepEqual(await headerOf(`<!-- ${og("/c.jpg")} --><script>var s = '${og("/s.jpg")}<title>no</title>';</script>${ld("x").replace('"x"', "{broken")}`), none);
  assert.deepEqual(await headerOf(`<title>Not found</title>${og("/404.jpg")}`, { status: 404 }), none);
});

test("a page naming hosts that never resolve gets no picture, and the lookups share one deadline", async () => {
  const { pageMeta } = await import("./page-meta.mjs");
  let lookups = 0;
  const never = () => {
    lookups += 1;
    return new Promise(() => {});
  };
  const html = `<title>Oaks</title>${og("https://a.example/a.jpg")}${og("https://b.example/b.jpg")}`;
  assert.deepEqual(await pageMeta(html, "https://example.com/", never, 20), { title: "Oaks" });
  assert.equal(lookups, 1);
});

test("the title is one bounded line and hostile markup does not slow the scan", async () => {
  const { title } = await headerOf(`<title>${"x".repeat(5000)}\nStatus: 500</title>`);
  assert.equal(title, `${"x".repeat(200)}…`);
  const { pageMeta } = await import("./page-meta.mjs");
  for (const hostile of ["<meta ".repeat(150_000), '<meta name="constructor" content="x"><meta name="__proto__" content="x">', '<a b="'.repeat(150_000), "<!--".repeat(250_000), "<title>".repeat(140_000), "<".repeat(1_000_000), `<meta ${"a ".repeat(400_000)}>`]) {
    const t0 = performance.now();
    await pageMeta(hostile, "https://example.com/", publicResolver);
    assert.ok(performance.now() - t0 < 1000, `took ${Math.round(performance.now() - t0)}ms on ${hostile.slice(0, 10)}`);
  }
});

// --- a picture's address ---------------------------------------------------------------------

async function picture({ body, type = "image/png", status = 200 }) {
  const transport = { "https:": fakeTransport(() => ({ status, headers: { "content-type": type }, body })) };
  return webFetchTool({ url: "https://example.com/p" }, { transport, resolver: publicResolver });
}
const drawn = (width, height) => sharp({ create: { width, height, channels: 3, background: "#336699" } });

test("web_fetch on a picture answers it made small, upright and without its metadata", async () => {
  const body = await drawn(3000, 2000).withExif({ IFD0: { Copyright: "someone at example.com" } }).jpeg().toBuffer();
  const r = await picture({ body, type: "image/jpeg" });
  assert.equal(r.isError, false);
  assert.match(r.text, /Picture: 3000x2000/);
  const out = await sharp(Buffer.from(r.image.data, "base64")).metadata();
  assert.deepEqual([out.width, out.height, out.exif], [1568, 1045, undefined]);
  assert.ok(Buffer.from(r.image.data, "base64").length <= 80 * 1024);
});

test("web_fetch re-encodes a picture already small enough, of every type it takes", async () => {
  for (const format of ["png", "webp", "gif", "avif", "jpeg"]) {
    const body = await drawn(40, 30).withExif({ IFD0: { Copyright: "someone" } }).toFormat(format).toBuffer();
    const r = await picture({ body, type: `image/${format}` });
    assert.equal(r.isError, false, format);
    assert.equal((await sharp(Buffer.from(r.image.data, "base64")).metadata()).exif, undefined, format);
  }
});

test("web_fetch says why it shows no picture", async () => {
  const png = await drawn(40, 30).png().toBuffer();
  const cases = [
    [{ body: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>' }, /not one/],
    // An SVG with AVIF's brand where the brand sits: libvips would read it as the SVG it is.
    [{ body: '<!--ftypavif--><svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>', type: "image/avif" }, /could not be read/],
    [{ body: '<?x ftypavif?><svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>', type: "image/avif" }, /could not be read/],
    [{ body: png.subarray(0, 20) }, /could not be read/],
    [{ body: await drawn(6000, 4200).png().toBuffer() }, /over 25 million pixels/],
    [{ body: await drawn(4100, 3000).avif({ effort: 0 }).toBuffer(), type: "image/avif" }, /over 12 million pixels/],
    [{ body: Buffer.concat([png, Buffer.alloc(MAX_PICTURE_BYTES)]) }, /over 10 MB/],
    [{ body: png, status: 404 }, /Status: 404/],
    [{ body: png, type: "image/tiff" }, /unsupported content type/],
  ];
  for (const [given, why] of cases) {
    const r = await picture(given);
    assert.equal(r.isError, true, String(why));
    assert.match(r.text, why);
    assert.equal(r.image, undefined);
  }
});

test("a reader that asked for no pictures still refuses one", async () => {
  const transport = fakeTransport(() => ({ headers: { "content-type": "image/png" }, body: "x" }));
  await assert.rejects(fetchPage("http://p.example/", { transport: { "http:": transport }, resolver: publicResolver }), /unsupported content type/);
});
