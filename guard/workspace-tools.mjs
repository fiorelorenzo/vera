// The two tools a browser mount adds for saving into the person's workspace when its shim is started with `--workspace-tools`:
//
//   save_url_to_workspace({ url, path?, overwrite?, pageUrl? })   the address fetched by the browser with the profile's own cookies, saved as a file
//   save_page_pdf_to_workspace({ path?, overwrite?, pageUrl? })   the open page printed to PDF, saved as a file
//
// A PDF could leave a browser profile only as base64 in an `evaluate_script` result, cut near 40 KB and through the model. These tools keep the bytes out of the conversation altogether:
// the shim reads them from the profile (`page-capture.mjs`) and sends them to the workspace service (`POST /v1/save`, `src/services/workspace/save.mjs`), and the answer is the path, size, type and
// sha256 of what was saved, never the bytes. A save is not a send to anyone: it writes the voice's own folder, where the trash undoes an overwrite, so no approval card is asked for it.
//
// Who is saving comes from the call, not from the model. The head signs the identity for the workspace audience (the person from the session, the voice from the agent whose tool this is) and puts it
// in the call's `_meta` (`vera/identity`, a patch of the head that applies to a stdio server started with `--workspace-tools`, docs/develop/head/mcp-calls.md); the shim hands it on as `x-vera-identity` and
// signs nothing itself, so it holds no identity key for this. A call without it is refused. The workspace address, its bearer and the mount's own name come from the environment the renderer
// gave this process; no argument names a profile, a voice or a person, and the service checks all three against the tenant file.
//
// Self-contained: this directory is copied alone into the head's image, so it imports `node:` modules and siblings only.
import { refusedHost } from "./host-class.mjs";
import { detectChallenge } from "./challenge-detect.mjs";
import { frameProbeFn, probeHoldsPassword, probeText } from "./frames.mjs";
import { fetchWithSession, headerOf, openCdp, pictureToPdf, printToPdf, webPages } from "./page-capture.mjs";

export const WORKSPACE_TOOL_NAMES = Object.freeze(["save_url_to_workspace", "save_page_pdf_to_workspace"]);
/** The `_meta` key the head puts the signed workspace identity under. */
export const IDENTITY_META = "vera/identity";
/** Read only by this module: the workspace's address and bearer, and the mount's own name. The browser server the shim starts never receives them. */
export const WORKSPACE_ENV = Object.freeze(["BROWSER_WORKSPACE_URL", "BROWSER_WORKSPACE_KEY", "BROWSER_WORKSPACE_MOUNT"]);

const PATH = { type: "string", description: "Where to save it, relative to your own workspace folder, `/` between folders (for example `invoices/2026-11/wix.pdf`). The name is cleaned: no dots at the start, no special characters." };
const OVERWRITE = { type: "boolean", description: "Replace a file that is already there (the old one goes to the trash). Without it a name that is taken is refused." };
const PAGE_URL = { type: "string", description: "The start of the address of the open page to use when several are open (the address as list_pages shows it)." };

const SAVE_URL = {
  name: "save_url_to_workspace",
  description:
    "Fetch an address with this browser profile's own session (its cookies, so a file behind a login downloads) and save the bytes as a file in your workspace folder. "
    + "Use it for an invoice or receipt link, a PDF, an export: take the link from the page (its href), then pass it here. The bytes never come back to you: the answer is the path, size, type and sha256. "
    + "Check `type`: a login page answers 200 as text/html and is saved as it came. Up to 25 MiB. A page of the profile must be open (new_page first).",
  inputSchema: { type: "object", properties: { url: { type: "string", description: "http(s) address of the file" }, path: PATH, overwrite: OVERWRITE, pageUrl: PAGE_URL }, required: ["url"], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

const SAVE_PDF = {
  name: "save_page_pdf_to_workspace",
  description:
    "Print the open page to a PDF and save it as a file in your workspace folder: for a receipt or statement that has no file to download. The bytes never come back to you: the answer is the path, size, type and sha256. "
    + "Chrome prints the page itself where it can; a Chrome with a screen (the product's) cannot, so the page is then saved as pictures in a PDF (`via` says which): the look is the page's, its text is not selectable. "
    + "When several pages are open, pageUrl names the one to print.",
  inputSchema: { type: "object", properties: { path: PATH, overwrite: OVERWRITE, pageUrl: PAGE_URL }, additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

/** The tool definitions for `tools/list`. */
export const workspaceTools = () => [SAVE_URL, SAVE_PDF];

/** Every argument a tool takes, so whatever else the model passes (a `profile`, a `voice`, a `person`) goes nowhere and is refused. */
const ALLOWED = { save_url_to_workspace: ["url", "path", "overwrite", "pageUrl"], save_page_pdf_to_workspace: ["path", "overwrite", "pageUrl"] };

const EXTENSION = { "application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "text/csv": ".csv", "application/json": ".json", "application/zip": ".zip", "text/html": ".html" };

const refusal = (text) => ({ isError: true, text });
class Refused extends Error {}

/** The file name a response names for itself: its `Content-Disposition`, else the last part of the address, else `download`, with an extension from its type when it has none. */
export function nameForDownload(url, headers) {
  let name = "";
  const disposition = headerOf(headers, "content-disposition") ?? "";
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(disposition);
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(disposition);
  try {
    if (star) name = decodeURIComponent(star[1].trim());
  } catch {
    /* a bad escape: try the next source */
  }
  if (!name && plain) name = plain[1].trim();
  if (!name) {
    try {
      const last = new URL(url).pathname.split("/").filter(Boolean).pop();
      if (last) name = decodeURIComponent(last);
    } catch {
      /* not decodable: the fallback below */
    }
  }
  name = name.split(/[\\/]/).pop() || "download";
  const type = (headerOf(headers, "content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!/\.[A-Za-z0-9]{1,8}$/.test(name) && EXTENSION[type]) name += EXTENSION[type];
  return name;
}

/** The name of a printed page: its title, else its host. */
export function nameForPage(page) {
  // A title is the page's to write: `/` and `\` would make folders of it.
  const title = page.title.replace(/[\\/]/g, "_").replace(/\s+/g, " ").trim();
  let host = "page";
  try {
    host = new URL(page.url).hostname;
  } catch {
    /* not an address */
  }
  return `${title || host}.pdf`;
}

/** What a page is called to the model when several are open: its origin and path, never its query or fragment (a one-time token can sit there). */
const shownAddress = (url) => {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(an address)";
  }
};

function choosePage(pages, pageUrl, { needsOne }) {
  if (pages.length === 0) throw new Refused("this profile has no web page open: open one (new_page) first, since the browser reads the file through a page of its own.");
  if (pageUrl !== undefined) {
    const match = pages.find((page) => page.url.startsWith(pageUrl));
    if (!match) throw new Refused(`no open page starts with that address. Open pages: ${pages.map((p) => shownAddress(p.url)).join(", ")}`);
    return match;
  }
  if (needsOne && pages.length > 1) throw new Refused(`several pages are open: say which to print with pageUrl (the start of its address). Open pages: ${pages.map((p) => shownAddress(p.url)).join(", ")}`);
  return pages[0];
}

/**
 * The pictures of a page, taken only where a picture of it is safe, and checked again before anything is kept. `gate.hold()` takes the front for the whole of it (another tab brought forward between two shots would
 * be in the PDF) and returns its release; `gate.clear()` says why the screen is not nobody's, or null (a person holds it, a typed password is held or asked for, or the service that knows could not be asked: it
 * fails closed). The page itself is read before the first shot and after the last, with the probe a frame is taken under: a password field with a value in it (a picture shows the bullets, or the text behind a
 * "show password" toggle) or a bot challenge, and nothing is uploaded when anything changed meanwhile. No gate means no picture.
 */
async function picturesUnderGuard(conn, gate, printError) {
  const refuse = (why) => new Refused(`the page could not be printed (${printError}) and a picture of it is not taken: ${why}`);
  if (!gate) throw refuse("nothing says nobody holds the screen");
  const release = await gate.hold();
  try {
    const judge = async () => {
      const held = await gate.clear();
      if (held) return held;
      const read = await conn.send("Runtime.evaluate", { expression: `(${frameProbeFn})()`, returnByValue: true }, { timeoutMs: 5000 }).catch(() => null);
      const answer = read?.result?.value;
      const text = probeText(answer);
      if (text === null) return "the page could not be read";
      if (probeHoldsPassword(answer)) return "a password field of the page holds a value";
      if (detectChallenge(text.slice(0, 20_000)).challenged) return "the page is a bot challenge";
      return null;
    };
    const before = await judge();
    if (before) throw refuse(before);
    const pdf = await pictureToPdf(conn);
    const after = await judge();
    if (after) throw refuse(`${after} (checked again after the pictures, which are dropped)`);
    return pdf;
  } finally {
    release();
  }
}

/**
 * A client of the workspace service for one browser mount.
 * @param {{ env?: Record<string, string | undefined>, cdpUrl: string, fetchFn?: typeof fetch, WebSocketImpl?: typeof WebSocket, timeoutMs?: number }} opts `env` is the shim's own environment; `cdpUrl` the debugging address its `--browserUrl` names
 * @returns {{ call: (name: string, args: unknown, extra: { identity: string | null, picture?: { hold: () => Promise<() => void>, clear: () => Promise<string | null> } }) => Promise<{ isError: boolean, text: string }> }}
 *   `extra.identity`: the value the head put in the call's `_meta`. `extra.picture`: the gate a picture of the page is taken under (`picturesUnderGuard`); without it none is taken.
 */
export function createWorkspaceClient({ env = process.env, cdpUrl, fetchFn = fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 180_000 }) {
  async function upload({ identity, path, bytes, overwrite }) {
    const url = new URL("/v1/save", env.BROWSER_WORKSPACE_URL);
    url.searchParams.set("path", path);
    url.searchParams.set("mount", env.BROWSER_WORKSPACE_MOUNT);
    if (overwrite) url.searchParams.set("overwrite", "1");
    const res = await fetchFn(url, {
      method: "POST",
      headers: { authorization: `Bearer ${env.BROWSER_WORKSPACE_KEY}`, "x-vera-identity": identity, "content-type": "application/octet-stream" },
      body: bytes,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* not JSON: the status says what it was */
    }
    if (res.status === 200 && body?.ok === true) return body;
    // The service's own words (its refusals name no page content), so the model can say why: a taken name, a voice that does not mount the workspace.
    throw new Refused(`the workspace did not save it (${res.status}): ${typeof body?.error === "string" ? body.error.slice(0, 300) : "no reason given"}`);
  }

  async function run(name, args, { identity, picture }) {
    const page = await (async () => {
      const pages = await webPages({ cdpUrl, token: env.BROWSER_TOKEN, fetchFn });
      return choosePage(pages, args.pageUrl, { needsOne: name === "save_page_pdf_to_workspace" });
    })();
    let conn;
    try {
      conn = await openCdp(page.ws.url, { WebSocketImpl, ...(page.ws.headers ? { headers: page.ws.headers } : {}) });
      if (name === "save_url_to_workspace") {
        const got = await fetchWithSession(conn, args.url);
        if (got.bytes.length === 0) throw new Refused("the address answered with no content: nothing was saved");
        const saved = await upload({ identity, path: args.path ?? nameForDownload(args.url, got.headers), bytes: got.bytes, overwrite: args.overwrite === true });
        const servedAs = (headerOf(got.headers, "content-type") ?? "").split(";")[0].trim();
        return { saved, via: "browser session", status: got.status, ...(servedAs ? { servedAs } : {}) };
      }
      let bytes;
      let via = "print";
      try {
        bytes = await printToPdf(conn);
      } catch (err) {
        if (/over the \d+ byte cap/.test(err.message)) throw err;
        // Chrome with a screen does not print through its debugging port: the picture of the page is the copy that can be made, and only under the rules a frame is taken under.
        bytes = await picturesUnderGuard(conn, picture, err.message);
        via = "pictures";
      }
      const saved = await upload({ identity, path: args.path ?? nameForPage(page), bytes, overwrite: args.overwrite === true });
      return { saved, via };
    } finally {
      conn?.close();
    }
  }

  return {
    async call(name, args, { identity, picture } = {}) {
      const allowed = ALLOWED[name];
      if (!allowed) return refusal(`unknown tool: ${String(name).slice(0, 64)}`);
      if (args === undefined || args === null) args = {};
      if (typeof args !== "object" || Array.isArray(args)) return refusal("arguments must be an object");
      const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
      if (unknown.length) return refusal(`unknown argument(s) for ${name}: ${unknown.slice(0, 8).map((k) => String(k).slice(0, 32)).join(", ")}; allowed: ${allowed.join(", ")}`);
      if (!env.BROWSER_WORKSPACE_URL || !env.BROWSER_WORKSPACE_KEY || !env.BROWSER_WORKSPACE_MOUNT) return refusal("this browser connector is not set up to save files (no workspace address). Tell the person and stop.");
      if (typeof identity !== "string" || identity === "") return refusal("this browser connector could not tell whose chat and which voice this is, so it saves nothing. Tell the person and stop.");
      if (args.path !== undefined && (typeof args.path !== "string" || args.path === "" || args.path.length > 512)) return refusal("path must be a non-empty string of at most 512 characters");
      if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") return refusal("overwrite must be true or false");
      if (args.pageUrl !== undefined && (typeof args.pageUrl !== "string" || !/^https?:\/\//i.test(args.pageUrl) || args.pageUrl.length > 2048)) return refusal("pageUrl must be the start of an http(s) address");
      if (name === "save_url_to_workspace") {
        if (typeof args.url !== "string" || args.url.length > 4096) return refusal("url must be an http(s) address");
        let parsed;
        try {
          parsed = new URL(args.url);
        } catch {
          return refusal("url must be an http(s) address");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return refusal("url must be an http(s) address");
        if (parsed.username || parsed.password) return refusal("url must not carry a user name or password");
        // The host as it parses (`http://2130706433/` is loopback): only a public name or address. A redirect cannot be judged here (Chrome follows it inside the fetch and tells nothing),
        // so the browser must be one whose own network path refuses internal addresses: the container's, which reaches the net only through its egress proxy, loopback included.
        const why = refusedHost(parsed.hostname);
        if (why) return refusal(`url is ${why}, not a file to fetch.`);
        if (!env.BROWSER_TOKEN) return refusal("this profile's Chrome is not behind the browser container's egress filter, so a redirect could not be kept off internal addresses: the file is not fetched. Tell the person and stop.");
      }
      try {
        const done = await run(name, args, { identity, picture });
        return { isError: false, text: JSON.stringify(done, null, 2) };
      } catch (err) {
        if (err instanceof Refused) return refusal(err.message);
        return refusal(`could not save the file: ${String(err?.message ?? err).slice(0, 300)}`);
      }
    },
  };
}
