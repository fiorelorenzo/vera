const fs = require('fs');
const path = require('path');

/**
 * Product patch: the picture of the page a browser tool call left (docs/develop/head/browser.md, "The browser card").
 *
 * The browser shim (`browser-guard/mcp-shim.mjs` in the deployment repo, switched on for one mount) runs inside
 * this container, takes a screenshot after a page-changing call and writes it to a short-lived file in one
 * directory. Nothing here writes: this reads a single file by an id the call's own result carried, and refuses
 * everything that is not exactly what the shim writes.
 */

/** 128 bits of lowercase hex. The only thing a request may name; a path is never built from anything else. */
const FRAME_ID = /^[0-9a-f]{32}$/;
/** What the shim keeps a frame for. The route enforces it as well, so a shim that missed a sweep serves nothing stale. */
const FRAME_TTL_MS = 15 * 60 * 1000;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const DEFAULT_DIR = '/tmp/vera-browser-frames';

const frameDir = () => process.env.BROWSER_FRAME_DIR || DEFAULT_DIR;
const frameTtlMs = () => Number(process.env.BROWSER_FRAME_TTL_MS) || FRAME_TTL_MS;

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The content type of a body by its first bytes, never by its name or by anything a request said. */
function sniff(buf) {
  if (buf.length > JPEG_MAGIC.length && buf.subarray(0, 3).equals(JPEG_MAGIC)) {
    return { ext: 'jpg', type: 'image/jpeg' };
  }
  if (buf.length > PNG_MAGIC.length && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { ext: 'png', type: 'image/png' };
  }
  return null;
}

/** The directory is one this process owns and nobody else can open: the shim makes it 0700. */
function directoryIsPrivate() {
  const dir = frameDir();
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return false;
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return false;
  }
  return (st.mode & 0o077) === 0;
}

/**
 * The frame named `id`, or `null` for anything at all that is not a fresh picture the shim wrote: an id that is
 * not 32 lowercase hex characters, a directory or file that is not private to this user, a symlink, an empty or
 * oversized file, one past its time to live (it is removed on the way), a body that is not a JPEG or a PNG, or a
 * name whose extension disagrees with its bytes. Never throws.
 *
 * @param {unknown} id
 * @returns {Promise<{ buffer: Buffer, contentType: string, expiresAt: number } | null>}
 */
async function readFrame(id) {
  if (typeof id !== 'string' || !FRAME_ID.test(id) || !directoryIsPrivate()) {
    return null;
  }
  for (const ext of ['jpg', 'png']) {
    const file = path.join(frameDir(), `${id}.${ext}`);
    let handle;
    try {
      handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      continue;
    }
    try {
      const st = await handle.stat();
      if (
        !st.isFile() ||
        st.size === 0 ||
        st.size > MAX_FRAME_BYTES ||
        (st.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && st.uid !== process.getuid())
      ) {
        return null;
      }
      const expiresAt = st.mtimeMs + frameTtlMs();
      if (Date.now() > expiresAt) {
        await fs.promises.unlink(file).catch(() => undefined);
        return null;
      }
      const buffer = Buffer.alloc(st.size);
      const { bytesRead } = await handle.read(buffer, 0, st.size, 0);
      const kind = bytesRead === st.size ? sniff(buffer) : null;
      if (kind == null || kind.ext !== ext) {
        return null;
      }
      return { buffer, contentType: kind.type, expiresAt: Math.floor(expiresAt) };
    } catch {
      return null;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  return null;
}

module.exports = { FRAME_ID, FRAME_TTL_MS, MAX_FRAME_BYTES, readFrame };
