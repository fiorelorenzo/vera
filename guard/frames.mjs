// The picture of each page the agent changed, kept for a card in the chat.
//
// The shim (`mcp-shim.mjs`, switched on per mount by `--page-frames`) takes one screenshot after a page-changing
// call, keeps it OUT of the model's context and adds one text line, `frame: <id> page: <n>` (the page the call acted on;
// `frame: <id>` alone when the browser server does not route by page), to that call's result. The head serves the file
// (a fork route, docs/develop/head/browser.md "The browser card") and draws it under the call, in the tab it belongs to. This file is the
// part that has no process in it: which calls get a frame, the line, the in-page read the guard uses to refuse a
// bot challenge, and the store (a directory of short-lived, owner-only files, each with a small JSON record of the tab it
// shows). It imports nothing from the repo, because it runs inside the LibreChat container beside the shim.
//
// What is stored is the privacy shape accepted on 2026-10-07 (docs/develop/decisions.md): a JPEG or PNG of a
// page, in one directory only this user can open, for `ttlMs`, at most `max` at a time (when it is over, a tab's older
// pictures go before any tab's newest one), never in a git checkout. The record beside a picture holds the tab and the
// site, never an address with a path.
// `docs/develop/servers/browser.md` ("A picture of each page the agent changed") is the account.

import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, chmodSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Page-changing calls only. Reads (`take_snapshot`, `take_screenshot`, `list_pages`, the console and network tools,
 * `wait_for`) get none, and neither does `evaluate_script`: a script only reads, and a picture after each one would be
 * a copy of a page nothing changed. */
export const FRAME_TOOLS = new Set([
  "navigate_page", "new_page", "select_page", "click", "drag", "fill", "fill_form", "type_text", "press_key", "upload_file", "handle_dialog",
]);

/** 128 bits, lowercase hex: the whole of what a card and the route may use to name a frame. */
export const FRAME_ID = /^[0-9a-f]{32}$/;
/** `frame: <id>`, and after it, when the shim knew which page the call acted on, ` page: <n>` (the `pageId` the browser server
 * prints in `list_pages`). The id is what names the file; the page is only which tab of the card the picture belongs to. */
export const FRAME_LINE = /^frame: ([0-9a-f]{32})(?: page: (\d{1,6}))?$/;
export const frameLine = (id, pageId) => `frame: ${id}${Number.isInteger(pageId) && pageId >= 0 && pageId <= 999_999 ? ` page: ${pageId}` : ""}`;

/** The page a `new_page` call opened: the one `[selected]` line of the page list it prints, or `undefined` when it is
 * not exactly one. A page cannot forge a line (a title and an address hold no line break), and a wrong answer here
 * can only show another tab of the same profile, never withhold a guard. */
export function selectedPageId(text) {
  const lines = String(text ?? "").split("\n");
  const at = lines.lastIndexOf("## Pages");
  if (at < 0) return undefined;
  const selected = lines.slice(at + 1).map((l) => /^(\d+): .*\[selected\](?: isolatedContext=[A-Za-z0-9_-]{1,64})?$/.exec(l)).filter(Boolean);
  return selected.length === 1 ? Number(selected[0][1]) : undefined;
}

/** In-page, no arguments: what the checks need to read, never sent to the model. The title, the start of the visible
 * text, and the widgets a bot challenge is made of, in the forms `challenge-detect.mjs` looks for; whether any password
 * field of the page holds a value (a login in progress, which a picture would show as bullets, or in the clear behind a "show
 * password" toggle); and the site the page is on (the host of an http or https address, never its path), for the frame's record. */
export const frameProbeFn = `() => {
  const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
  const text = clip(document.body ? document.body.innerText : "", 3000);
  const frames = Array.from(document.querySelectorAll("iframe")).slice(0, 30)
    .map((f) => 'iframe "' + clip(f.title, 80).replace(/"/g, "'") + '" ' + clip(f.src, 200));
  const widgets = Array.from(document.querySelectorAll('[class*="cf-turnstile"],[class*="g-recaptcha"],[class*="h-captcha"],[class*="cf-chl-"],[id^="cf-challenge"]')).slice(0, 10)
    .map((e) => "<" + clip(e.tagName, 20).toLowerCase() + ' class="' + clip(e.getAttribute("class"), 80) + '" id=' + clip(e.id, 40) + ">");
  const scripts = Array.from(document.querySelectorAll("script[src]")).slice(0, 60).map((s) => clip(s.src, 200))
    .filter((s) => /challenge-platform|challenges\\.cloudflare\\.com|hcaptcha\\.com\\/captcha|recaptcha\\/(api2|enterprise)/.test(s));
  // A password field, or a field that is one under another type (a "show password" toggle makes it type=text): by its type,
  // its autocomplete hint, or a name, id, placeholder or label that says so, with a value in it.
  const passwordFilled = Array.from(document.querySelectorAll("input")).some((i) => String(i.value) !== "" && (i.type === "password"
    || /password/i.test(i.autocomplete || "") || /pass(word|wd|code|phrase)?|passwort|contrase|mot de passe|parola/i.test([i.name, i.id, i.placeholder, i.getAttribute("aria-label")].join(" "))));
  return { title: clip(document.title, 200), address: clip(location.href, 300), text, extras: frames.concat(widgets, scripts).join("\\n"), passwordFilled, host: /^https?:$/.test(location.protocol) ? clip(location.host, 200) : "" };
}`;

/** In-page, no arguments: what the page shows that keeps scripts off it, in it and in the frames of its own site.
 * `"message"`: a message is being written (a box for one holds words, a box is named for a message, or an editor stands
 * beside a subject field). `"money"`: it shows an account (an IBAN, or a balance and its figure), for a bank no list
 * names. `false` otherwise. A read-only field is not a box. */
export const draftProbeFn = `() => {
  const docs = [document];
  for (let i = 0; i < docs.length && docs.length < 30; i++) {
    for (const frame of docs[i].querySelectorAll("iframe")) if (frame.contentDocument) docs.push(frame.contentDocument);
  }
  const named = (el) => [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("name"), el.id].join(" ");
  const shown = (el) => el.getClientRects().length > 0;
  let editor = false;
  let subject = false;
  for (const doc of docs) {
    const boxes = Array.from(doc.querySelectorAll('textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'));
    if (doc.designMode === "on" && doc.body) boxes.push(doc.body);
    for (const el of boxes) {
      if (el.readOnly || el.disabled || el.getAttribute("aria-readonly") === "true" || !shown(el)) continue;
      if (String(el.value ?? el.textContent).trim() !== "") return "message";
      if (/message body|corpo del (messaggio|testo)|\\bcompose\\b|(write|type) (a |your )?(message|e-?mail)|(scrivi|digita) (un |il tuo )?(messaggio|e-?mail)/i.test(named(el))) return "message";
      editor = true;
    }
    subject = subject || Array.from(doc.querySelectorAll("input")).some((el) => shown(el) && /(^| )(subject|oggetto)\\b/i.test(named(el)));
  }
  if (editor && subject) return "message";
  const shows = (text) => /\\bIT\\d{2}\\s?[A-Z]\\s?\\d{4}|\\bIBAN\\b\\W{0,4}[A-Z]{2}\\d{2}/.test(text)
    || /\\b(saldo( (disponibile|contabile|attuale))?|(available|account|current) balance)\\b\\s*:?\\s*([€$£]|EUR)?\\s*-?\\d/i.test(text);
  return docs.some((doc) => shows(doc.body ? doc.body.innerText : "")) ? "money" : false;
}`;

/** What the record of a frame says about the page, from the answer of the in-page read: the site (a host and a port at most, so
 * no path, query or credentials can ride along) and the page's title, one short line, left out when Chrome made it up from the
 * address (an untitled page is named by its address, which carries the path). A field of an unexpected shape is left out. */
export function probeSite(answer) {
  const host = typeof answer?.host === "string" && /^[a-z0-9]([a-z0-9.-]{0,198}[a-z0-9])?(:\d{1,5})?$/i.test(answer.host) ? answer.host.toLowerCase() : undefined;
  let title = typeof answer?.title === "string" ? answer.title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) : "";
  const lower = title.toLowerCase();
  const addressLike = /^[a-z][a-z0-9+.-]*:\/\/|^(?:about|chrome|file|data|blob|javascript|view-source):/i.test(title)
    || /^[^\s/?#]+\.[^\s/?#]+[/?#]/.test(title)
    || (host !== undefined && lower.startsWith(host.replace(/:\d+$/, "")) && /^(?::\d+)?(?:[/?#]|$)/.test(lower.slice(host.replace(/:\d+$/, "").length)));
  if (addressLike) title = "";
  return { host, title };
}

/** The text a probe answer stands for, in the shape `detectChallenge` reads (title first, then the address, the page and the widgets),
 * or `null` when the answer is not the shape the function returns. */
export function probeText(answer) {
  if (!answer || typeof answer !== "object" || typeof answer.title !== "string" || typeof answer.text !== "string" || typeof answer.extras !== "string") return null;
  return `${answer.title}\n${typeof answer.address === "string" ? answer.address : ""}\n${answer.text}\n${answer.extras}`;
}

/** Whether a probe answer means "do not take a picture of this page" for the password's sake: a field holds a value, or the
 * answer does not say (an answer of another shape is not known to be clean). */
export const probeHoldsPassword = (answer) => !answer || answer.passwordFilled !== false;

/**
 * `chrome-devtools-mcp` does not return a screenshot of 2,000,000 bytes or more: it writes it to a temporary file of its own,
 * `<tmpdir>/chrome-devtools-mcp-XXXXXX/screenshot.<ext>`, and answers with the text "Saved screenshot to <path>." That copy
 * is outside the frame directory, its time to live and its cap, so the shim removes it: the file and its directory, and only
 * when the path is exactly that shape under the temporary directory and the file is a regular file. Returns whether it did.
 */
export function discardSavedShot(result, tmp = tmpdir()) {
  const text = (Array.isArray(result?.content) ? result.content : []).filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  const m = /^Saved screenshot to (\/.+)\.$/m.exec(text);
  if (!m) return false;
  try {
    const file = m[1];
    const dir = dirname(file);
    if (!/^screenshot\.(jpeg|png|webp)$/.test(basename(file)) || !basename(dir).startsWith("chrome-devtools-mcp-")) return false;
    if (realpathSync(dirname(dir)) !== realpathSync(tmp) || !lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) return false;
    unlinkSync(file);
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

const NAME = /^([0-9a-f]{32})\.(jpg|png|json|tmp)$/;
const TMP_GRACE_MS = 60_000;

/** A JPEG or a PNG by its first bytes, never by what the browser server said it was. */
export function imageKind(buf) {
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  return null;
}

/**
 * The record of a frame, written as `<id>.json` beside the picture: which tab it shows (`port` is the profile's debugging port,
 * `pageId` the page number the browser server uses for the tab), the site and title, the tool that was called and when. Only
 * what has the expected shape is kept, so a record is small and can hold nothing a page chose (no address with a path, no text).
 */
export function frameRecord(meta, ts) {
  const int = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
  const site = probeSite({ host: meta?.host, title: meta?.title });
  return {
    v: 1,
    port: int(meta?.port, 65535),
    pageId: int(meta?.pageId, 999_999),
    host: site.host,
    title: site.title === "" ? undefined : site.title,
    tool: typeof meta?.tool === "string" && /^[a-z_]{1,40}$/.test(meta.tool) ? meta.tool : undefined,
    ts,
  };
}

/**
 * The directory of frames. Every picture is `<id>.jpg|png` with its record `<id>.json`, mode 0600, in a directory of mode 0700
 * that this user owns (anything else at that path and nothing is stored). Files are written under a temporary name and renamed,
 * so a reader never sees half of one; a file older than `ttlMs` is removed whenever the store is touched and the head refuses to
 * serve it in any case. More than `max` pictures removes the oldest, except that the newest picture of each tab (profile port
 * and page number, from the records) goes last: a turn across several tabs keeps each tab's latest while the older pictures of a
 * busy tab make room.
 */
export function createFrameStore({ dir, ttlMs, max, maxBytes, now = Date.now, uid = process.getuid?.() }) {
  const written = new Set();

  function ensureDir() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) throw new Error("the frame directory is not a directory this user owns");
    if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  }

  function entries() {
    const list = [];
    for (const name of readdirSync(dir)) {
      const m = NAME.exec(name);
      if (!m) continue;
      try {
        const st = lstatSync(join(dir, name));
        if (st.isFile()) list.push({ name, id: m[1], ext: m[2], at: st.mtimeMs });
      } catch {
        // Gone between the listing and the stat.
      }
    }
    return list;
  }

  function remove(name) {
    try {
      unlinkSync(join(dir, name));
    } catch {
      // Already gone.
    }
    written.delete(name);
  }

  /** A picture and its record. */
  const removeFrame = (e) => {
    remove(e.name);
    remove(`${e.id}.json`);
  };

  /** The tab a record shows, as `<port>:<page>` (`-` when the browser server named no page), or `null` when there is none. */
  const tabKey = (r) => (Number.isInteger(r?.port) ? `${r.port}:${Number.isInteger(r.pageId) ? r.pageId : "-"}` : null);

  /** The tab a stored picture shows, or `null` when it has no readable record (an older shim wrote none). */
  function tabOf(e) {
    try {
      return tabKey(JSON.parse(readFileSync(join(dir, `${e.id}.json`), "utf8")));
    } catch {
      return null;
    }
  }

  /** Removes what has expired and, if `room` frames would still not fit, the oldest. A tab's newest picture goes last; when the
   * picture about to be written is of tab `incoming` (a `<port>:<page>` key), that tab's current newest is not its newest any
   * more. Returns the names left. */
  function sweep(room = 0, incoming = null) {
    ensureDir();
    const t = now();
    const live = [];
    const records = [];
    for (const e of entries()) {
      if (t - e.at > (e.ext === "tmp" ? TMP_GRACE_MS : ttlMs)) (e.ext === "jpg" || e.ext === "png" ? removeFrame(e) : remove(e.name));
      else if (e.ext === "json") records.push(e);
      else if (e.ext !== "tmp") live.push(e);
    }
    live.sort((a, b) => a.at - b.at);
    // A record whose picture is gone (another process evicted it, or a write stopped between the two) goes after a grace period.
    const ids = new Set(live.map((e) => e.id));
    for (const r of records) if (!ids.has(r.id) && t - r.at > TMP_GRACE_MS) remove(r.name);
    let over = live.length + room - max;
    if (over <= 0) return live.map((e) => e.name);
    const tabs = live.map((e) => tabOf(e));
    const newest = new Map();
    live.forEach((e, i) => {
      if (tabs[i] !== null) newest.set(tabs[i], e.id);
    });
    const isNewest = (i) => tabs[i] !== null && tabs[i] !== incoming && newest.get(tabs[i]) === live[i].id;
    const order = [...live.keys()].filter((i) => !isNewest(i)).concat([...live.keys()].filter(isNewest));
    const gone = new Set();
    for (const i of order) {
      if (over <= 0) break;
      removeFrame(live[i]);
      gone.add(i);
      over -= 1;
    }
    return live.filter((_, i) => !gone.has(i)).map((e) => e.name);
  }

  function writeNew(name, data) {
    const tmp = `${name.split(".")[0]}.tmp`;
    const fd = openSync(join(dir, tmp), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      if (fstatSync(fd).uid !== uid && uid !== undefined) throw new Error("the frame file is not this user's");
      let off = 0;
      while (off < data.length) off += writeSync(fd, data, off);
    } catch (err) {
      closeSync(fd);
      remove(tmp);
      throw err;
    }
    closeSync(fd);
    renameSync(join(dir, tmp), join(dir, name));
    written.add(name);
  }

  return {
    sweep,
    /**
     * Stores one image with the record of the tab it shows (`meta`: `port`, `pageId`, `host`, `title`, `tool`) and returns its
     * id, or throws (not an image, too large, no usable directory). The record is best effort: a picture is never lost for it.
     */
    put(buf, meta = {}) {
      if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > maxBytes) throw new Error("not a frame of a size this store keeps");
      const kind = imageKind(buf);
      if (!kind) throw new Error("not a JPEG or a PNG");
      const record = frameRecord(meta, now());
      sweep(1, tabKey(record));
      const id = randomBytes(16).toString("hex");
      writeNew(`${id}.${kind}`, buf);
      try {
        writeNew(`${id}.json`, Buffer.from(JSON.stringify(record)));
      } catch {
        // Without it the picture is one of an unknown tab: it goes before any tab's newest when the store is over its cap.
      }
      return id;
    },
    /** What this process wrote, removed (a graceful end). What it could not remove expires on its own. */
    clearAll() {
      for (const name of [...written]) remove(name);
    },
  };
}
