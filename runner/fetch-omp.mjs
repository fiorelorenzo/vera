#!/usr/bin/env node
// Puts the pinned omp of `omp-pin.json` into a directory: `node runner/fetch-omp.mjs <dir>` leaves `<dir>/omp-<version>/omp`, read-only, and prints its path. The bytes come from
// the release on GitHub and are kept only when their sha256 is the pin's, so a swapped or half download never becomes a binary. A directory that already holds the pinned bytes
// is left as it is.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const PIN = JSON.parse(readFileSync(new URL("./omp-pin.json", import.meta.url), "utf8"));

/** `linux-x64`, `darwin-arm64`, ...: the name of the release asset after `omp-`. */
export const platformKey = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;

export async function sha256OfFile(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

export async function fetchOmp(dir, { pin = PIN, platform = platformKey() } = {}) {
  const sha256 = pin.sha256[platform];
  if (!sha256) throw new Error(`omp ${pin.version} has no pin for ${platform}`);
  const home = join(resolve(dir), `omp-${pin.version}`);
  const path = join(home, "omp");
  if (existsSync(path) && (await sha256OfFile(path)) === sha256) return path;
  mkdirSync(home, { recursive: true });
  const url = `https://github.com/can1357/oh-my-pi/releases/download/v${pin.version}/omp-${platform}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answers ${response.status}`);
  const part = `${path}.part`;
  rmSync(part, { force: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
  const actual = await sha256OfFile(part);
  if (actual !== sha256) {
    rmSync(part, { force: true });
    throw new Error(`${url} is ${actual}, the pin says ${sha256}: not installed`);
  }
  await chmod(part, 0o555);
  renameSync(part, path);
  return path;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) {
    console.error("usage: node runner/fetch-omp.mjs <directory>");
    process.exit(2);
  }
  console.log(await fetchOmp(process.argv[2]));
}
