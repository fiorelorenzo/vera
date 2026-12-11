// LOR-601: what the live browser panel may photograph, decided before any shot and from the tab's address and title
// alone, plus the in-page read for what only the page knows. `live-reader.mjs` asks both.
//
// A picture of a logged-in Chrome is the most sensitive thing this product streams, so the rule is a closed door with a
// short list of rooms that are opened: only `http:` and `https:` tabs, never a host on the tenant's `neverPicture` list
// (the product's built-in list plus the tenant's own, `packages/core/browser-live.mjs`), never a tab whose title or path
// says `vault`, and never a profile the tenant switched `pictures: off`. In the page itself it also withholds a one-time
// code field, a card field (`autocomplete="cc-*"`) and a frame from a card processor, none of which the shim's password
// read looks for. What it returns for a denied tab is a reason, never a picture.

/** Why a tab is not photographed. `private`: its address or title is on the closed list, or it is not a web page. */
export const DENIED = Object.freeze({ private: "private" });

const globToRegExp = (pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");

/**
 * @param {{ hosts: readonly string[], words: readonly string[] }} lists
 * @returns {(tab: { url?: string, title?: string }) => boolean} whether the tab is a page that is never photographed
 */
export function createPictureDenial({ hosts, words }) {
  const patterns = hosts.map(globToRegExp);
  const needles = words.map((w) => w.toLowerCase()).filter((w) => w !== "");
  return ({ url, title }) => {
    let u;
    try {
      u = new URL(String(url ?? ""));
    } catch {
      return true;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    const host = u.hostname.toLowerCase();
    if (patterns.some((re) => re.test(host))) return true;
    const text = `${String(title ?? "")}\n${decodeSafely(u.pathname)}`.toLowerCase();
    return needles.some((needle) => text.includes(needle));
  };
}

function decodeSafely(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Card-processor hosts whose frame on a page means a card form: Stripe, Adyen, Braintree, PayPal, Nexi. */
export const PROCESSOR_FRAME_HOSTS = Object.freeze(["stripe.com", "stripe.network", "adyen.com", "braintreegateway.com", "braintree-api.com", "paypal.com", "paypalobjects.com", "nexi.it", "nexi.com", "nexigroup.com"]);

/** In-page, no arguments: what a picture must not show that the shim's password read (`frameProbeFn`) does not look for. A one-time
 * code field, a card field by its `autocomplete` hint, a frame from a card processor. Top document only, as the shim's read. */
export const privacyProbeFn = `() => {
  const hosts = ${JSON.stringify(PROCESSOR_FRAME_HOSTS)};
  const q = (s) => document.querySelector(s) !== null;
  const otp = q('input[autocomplete~="one-time-code"]');
  const card = q('input[autocomplete^="cc-"]') || q('input[autocomplete*=" cc-"]');
  const processorFrame = Array.from(document.querySelectorAll("iframe")).slice(0, 80).some((f) => {
    try {
      const h = new URL(f.src, location.href).hostname.toLowerCase();
      return hosts.some((x) => h === x || h.endsWith("." + x));
    } catch (e) {
      return false;
    }
  });
  return { otp, card, processorFrame, href: location.href, title: document.title };
}`;

/** Whether the answer of `privacyProbeFn` means "no picture". An answer of another shape is not known to be clean. */
export const probeIsSensitive = (answer) =>
  !answer || typeof answer !== "object" || answer.otp !== false || answer.card !== false || answer.processorFrame !== false;
