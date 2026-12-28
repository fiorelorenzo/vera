// What the overlay Dockerfile COPYs from the product's own tree besides the rendered brand, staged into a build context. `build.mjs` (a box's build) and
// `tools/ci-boot.mjs` (CI's isolated one) both call it, so the image they build has the same `/app/browser-guard`, `/app/connect` and `/app/mcp` as the one that ships.
import { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { npxPackageSets } from "../../src/shared/stdio-pin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PRODUCT_ROOT = join(HERE, "..", "..");

/**
 * The browser guard the image carries at `/app/browser-guard` (the shim and the head's approval hook), copied from the product's own tree into `<buildRoot>/browser-guard`
 * without its tests and fixtures. It used to be a read-only mount of the host's checkout, which a box that is only Docker has no checkout to give.
 */
export function stageBrowserGuard(buildRoot, productRoot = PRODUCT_ROOT) {
  const to = join(buildRoot, "browser-guard");
  rmSync(to, { recursive: true, force: true });
  cpSync(join(productRoot, "guard"), to, { recursive: true, filter: (path) => !/(\.test|\.fixture)\.mjs$|node_modules/.test(path) });
  return to;
}

/**
 * The client a person's machine downloads to connect, the two files `connect` serves (`vera.mjs` and `connect.sh`, never its tests), copied into
 * `<buildRoot>/connect` for the image's `/app/connect`: the head serves them at `/connect/vera.mjs` and `/connect.sh`, so a machine gets the client of the version
 * the installation runs, from the image and not from a checkout.
 */
export function stageConnect(buildRoot, productRoot = PRODUCT_ROOT) {
  const to = join(buildRoot, "connect");
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const file of ["vera.mjs", "connect.sh"]) copyFileSync(join(productRoot, "connect", file), join(to, file));
  return to;
}

/** The guide a person reads inside the head (`docs/use`, `docs/administer`, pictures included), copied into `<buildRoot>/guide` for the image's `/app/guide`. */
export function stageGuide(buildRoot, productRoot = PRODUCT_ROOT) {
  const to = join(buildRoot, "guide");
  rmSync(to, { recursive: true, force: true });
  for (const door of ["use", "administer"]) cpSync(join(productRoot, "docs", door), join(to, door), { recursive: true });
  return to;
}

/** The pinned MCP packages the image installs under `/app/mcp` (`mcp/package.json` and its lockfile) the launcher of the PostgreSQL connector it carries beside them and the script that fetches a tenant's `npx` packages, copied beside the Dockerfile when the context is not the checkout's own directory. */
export function stageMcpPackages(contextDir, from = HERE) {
  mkdirSync(join(contextDir, "mcp"), { recursive: true });
  for (const file of ["package.json", "package-lock.json", "postgres-connection.mjs", "postgres-launch.mjs", "warm-npx.mjs"]) copyFileSync(join(from, "mcp", file), join(contextDir, "mcp", file));
}

/**
 * The packages the tenant's `npx` servers run, as `<buildRoot>/npx-packages.json` (a list of sets of specs, `[]` when there is none), for the image to fetch once while it is built
 * (`mcp/warm-npx.mjs`): the head then starts them with no download, and two starts never write into one cache. The tenant file names each one at an exact version, so what is
 * fetched is what is mounted.
 */
export function stageStdioPackages(buildRoot, tenant) {
  mkdirSync(buildRoot, { recursive: true });
  const file = join(buildRoot, "npx-packages.json");
  writeFileSync(file, `${JSON.stringify(npxPackageSets(tenant))}\n`);
  return file;
}
