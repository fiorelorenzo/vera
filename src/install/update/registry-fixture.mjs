// LOR-779: a registry for tests: one repository of releases (`<prefix>/own/assistant-release`), served over HTTP on a loopback port the way a real registry answers the three reads
// the update makes (the tag list, a manifest, its config blob), with the token challenge of GHCR when asked and an image index when asked.
import { createServer } from "node:http";
import { releaseLabels } from "./release.mjs";

export const digest = (c) => `sha256:${c.repeat(64)}`;
export const releaseOf = (version, c) => ({ version, images: { head: `r/librechat@${digest(c)}`, services: `r/assistant-services@${digest(c)}`, worker: `r/assistant-worker@${digest(c)}` } });

/**
 * A registry with one repository of releases. `auth` makes it answer the token challenge the way GHCR does (a realm on the same server, Basic login there);
 * `index` makes each tag an index of two platforms (a `docker buildx` image) instead of one manifest.
 */
export async function fakeRegistry({ releases, auth = false, index = false }) {
  const seen = [];
  const blobs = new Map();
  const manifests = new Map();
  for (const rel of releases) {
    const config = JSON.stringify({ config: { Labels: releaseLabels(rel) } });
    const configDigest = `sha256:${String(blobs.size + 1).padStart(64, "c")}`;
    blobs.set(configDigest, config);
    const single = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: configDigest } });
    const singleDigest = `sha256:${String(manifests.size + 1).padStart(64, "d")}`;
    manifests.set(singleDigest, single);
    if (index) {
      const idx = JSON.stringify({ schemaVersion: 2, manifests: [{ digest: `sha256:${"f".repeat(64)}`, platform: { architecture: "unknown", os: "unknown" } }, { digest: singleDigest, platform: { architecture: "amd64", os: "linux" } }] });
      manifests.set(rel.version, idx);
    } else manifests.set(rel.version, single);
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    seen.push({ path: url.pathname, authorization: req.headers.authorization ?? null });
    if (url.pathname === "/token") {
      const ok = req.headers.authorization === `Basic ${Buffer.from("puller:secret").toString("base64")}`;
      res.writeHead(ok ? 200 : 401).end(ok ? JSON.stringify({ token: "bearer-1" }) : "");
      return;
    }
    if (auth && req.headers.authorization !== "Bearer bearer-1") {
      res.writeHead(401, { "www-authenticate": `Bearer realm="http://127.0.0.1:${server.address().port}/token",service="reg",scope="repository:own/assistant-release:pull"` }).end();
      return;
    }
    const tags = /^\/v2\/own\/assistant-release\/tags\/list$/.exec(url.pathname);
    if (tags) {
      const all = ["latest", ...releases.map((r) => r.version)];
      const start = Number(url.searchParams.get("last") ?? 0);
      const page = all.slice(start, start + 2);
      const headers = { "content-type": "application/json" };
      if (start + 2 < all.length) headers.link = `</v2/own/assistant-release/tags/list?last=${start + 2}>; rel="next"`;
      res.writeHead(200, headers).end(JSON.stringify({ name: "own/assistant-release", tags: page }));
      return;
    }
    const manifest = /^\/v2\/own\/assistant-release\/manifests\/(.+)$/.exec(url.pathname);
    if (manifest && manifests.has(manifest[1])) {
      res.writeHead(200, { "content-type": "application/json", "docker-content-digest": `sha256:${"9".repeat(64)}` }).end(manifests.get(manifest[1]));
      return;
    }
    const blob = /^\/v2\/own\/assistant-release\/blobs\/(.+)$/.exec(url.pathname);
    if (blob && blobs.has(blob[1])) {
      res.writeHead(200).end(blobs.get(blob[1]));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

