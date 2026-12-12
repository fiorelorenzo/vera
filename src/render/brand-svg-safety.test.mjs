// LOR-688: `brand/svg-safety.mjs` judges an uploaded SVG; `render-avatars.mjs` judges the same way before it embeds one.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { svgProblem } from "./brand/svg-safety.mjs";
import { loadSpec } from "./brand/render-avatars.mjs";
import { renderAvatarSvg, renderAvatarPng } from "./brand/avatar.mjs";

const wrap = (inner, attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100"${attrs}>${inner}</svg>`;

const LOGO = wrap('<defs><linearGradient id="g"><stop offset="0" stop-color="#2C1D71"/><stop offset="1" stop-color="#EAE5FF"/></linearGradient><style>.a{fill:url(#g)}</style></defs><path class="a" d="M0 0h100v100z"/><use href="#p" xlink:href="#p"/><circle r="4" style="fill:url(#g);stroke:#000"/>');

const REFUSED = [
  ["script", wrap("<script>alert(1)</script>"), /<script>/],
  ["script with a namespace-looking name", wrap("<script >x</script>"), /<script>/],
  ["an on* attribute", wrap('<rect width="1" height="1" onload="x()"/>'), /event handler \(onload/],
  ["an on* attribute on the root", wrap("<g/>", ' onclick="x()"'), /event handler/],
  ["foreignObject", wrap("<foreignObject><div/></foreignObject>"), /foreignObject/],
  ["iframe", wrap("<iframe src='#a'/>"), /<iframe>/],
  ["object", wrap("<object data='#a'/>"), /<object>/],
  ["embed", wrap("<embed/>"), /<embed>/],
  ["an https href", wrap('<image href="https://example.com/a.png"/>'), /only a link inside the same drawing/],
  ["an http xlink:href", wrap('<image xlink:href="http://example.com/a.png"/>'), /xlink:href/],
  ["a data: href", wrap('<image href="data:image/png;base64,AAAA"/>'), /data:/],
  ["a file: href", wrap('<image href="file:///etc/passwd"/>'), /file:/],
  ["a relative href", wrap('<image href="../secret.png"/>'), /\.\.\/secret\.png/],
  ["an empty href", wrap('<use href=""/>'), /only a link inside/],
  ["a javascript href written with character references", wrap('<a href="&#106;avascript:alert(1)"><g/></a>'), /javascript/],
  ["a src attribute", wrap('<image src="a.png"/>'), /src/],
  ["a url() to the web in an attribute", wrap('<rect fill="url(https://example.com/x#a)"/>'), /url\(https:\/\/example\.com/],
  ["a url() to a file in a style attribute", wrap('<rect style="fill:url(file:///etc/passwd)"/>'), /url\(file:/],
  ["a quoted relative url()", wrap(`<rect filter="url('x.svg#f')"/>`), /url\(x\.svg#f\)/],
  ["a url() in a style block", wrap("<style>.a{fill:url(http://example.com/x)}</style>"), /<style> reaches outside/],
  ["@import in a style block", wrap('<style>@import url("http://example.com/a.css");</style>'), /@import/],
  ["@import with a bare string", wrap('<style>@import "a.css";</style>'), /@import/],
  ["@import inside CDATA", wrap("<style><![CDATA[@import 'a.css';]]></style>"), /@import/],
  ["a DOCTYPE", `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${wrap("<g/>")}`, /DOCTYPE/],
  ["an entity declaration", `<!DOCTYPE svg [<!ENTITY a "x">]>${wrap("<g>&a;</g>")}`, /DOCTYPE/],
  ["an entity declaration without a visible DOCTYPE keyword case", `<!doctype svg [<!entity a "x">]>${wrap("<g/>")}`, /DOCTYPE/],
  ["an external style sheet", `<?xml-stylesheet href="a.css"?>${wrap("<g/>")}`, /style sheet/],
  ["an animation of href", wrap('<a><set attributeName="href" to="https://example.com"/></a>'), /animates href/],
];

for (const [name, svg, why] of REFUSED) {
  test(`an SVG with ${name} is refused, and the reason says so`, () => {
    const problem = svgProblem(svg);
    assert.notEqual(problem, null, name);
    assert.match(problem, why);
  });
}

test("an ordinary logo passes: gradients, a style block, same-document references, an xml prolog and a comment", () => {
  assert.equal(svgProblem(LOGO), null);
  assert.equal(svgProblem(`<?xml version="1.0" encoding="UTF-8"?>\n<!-- exported -->\n${LOGO}`), null);
  assert.equal(svgProblem(wrap('<text font-family="Inter, sans-serif">Home</text><g filter="url(#f)" clip-path="url( &quot;#c&quot; )"/>')), null);
});

test("a commented-out script is not in the picture, so it does not refuse it", () => {
  assert.equal(svgProblem(wrap("<!-- <script>alert(1)</script> --><g/>")), null);
});

function tenantWith(svg) {
  const dir = mkdtempSync(join(tmpdir(), "svg-safety-"));
  mkdirSync(join(dir, "brand"), { recursive: true });
  writeFileSync(join(dir, "brand", "logo.svg"), svg);
  return dir;
}

test("the renderer refuses a logo the Settings upload would have refused, naming the file and why", async () => {
  const dir = tenantWith(wrap('<image href="http://127.0.0.1:9/x.png" width="5" height="5"/>'));
  try {
    await assert.rejects(loadSpec({ kind: "logo", logo: "brand/logo.svg", hue: "homebase" }, dir, "Chat"), /brand\/logo\.svg is refused because its href points to "http:\/\/127\.0\.0\.1:9\/x\.png"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rasterising an SVG that names an external resource fetches nothing (the rasteriser refuses it on its own)", async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.end("x");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const hostile = wrap(`<style>@import url(${base}/css);</style><image href="${base}/img.png" width="50" height="50"/><image href="file:///etc/hostname" width="10" height="10"/><rect width="10" height="10" fill="url(${base}/f#a)"/>`);
    // The avatar's own renderer, given the markup as the renderer would embed it had it not been refused above.
    const spec = { kind: "logo", hue: "homebase", logoMarkup: hostile.replace(/^[\s\S]*?<svg\b[^>]*>/, "").replace(/<\/svg>\s*$/, ""), logoViewBox: [0, 0, 100, 100] };
    const palette = { homebase: { fg: "#1f2328", bg: "#eaeef2", ring: "#1f2328", dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" } } };
    const png = await renderAvatarPng(renderAvatarSvg(spec, palette, { theme: "light", shape: "disc" }), 64);
    assert.ok(png.length > 0);
    assert.deepEqual(hits, []);
  } finally {
    server.close();
  }
});
