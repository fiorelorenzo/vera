// The logos the product ships for the sites a browser profile is usually signed in to (LOR-774): simplified marks, SVG, one file per host in `shipped-logos/`.
// A host in this list is answered from these bytes, never fetched: no request leaves the installation for it. The served file passes `svgProblem` like any logo.
// `google.com.svg` is Google's own four-colour G (LOR-825), the same artwork as `src/services/settings/connector-catalog/logos/google.svg`, whose sources
// (`marks.mjs`) are https://upload.wikimedia.org/wikipedia/commons/c/c1/Google_%22G%22_logo.svg and https://developers.google.com/identity/branding-guidelines.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "shipped-logos");
export const SHIPPED_SITES = ["google.com", "github.com", "linear.app", "linkedin.com", "x.com", "microsoft.com"];
const cache = new Map();

/** `{ type, bytes }` for a host of the list, else null. */
export function shippedSiteLogo(host) {
  const name = typeof host === "string" ? host.toLowerCase() : "";
  if (!SHIPPED_SITES.includes(name)) return null;
  if (!cache.has(name)) cache.set(name, { type: "image/svg+xml", bytes: readFileSync(join(DIR, `${name}.svg`)) });
  return cache.get(name);
}
