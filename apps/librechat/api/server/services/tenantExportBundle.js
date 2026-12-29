/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("A person's own export").
 *
 * The files of one export while it is prepared, and the archive made of them. A file is kept under a number, never under its name, so no name can
 * write outside the folder; its name in the archive is made here, where nothing of it can leave the folder a person unpacks into, and two files never
 * take the same one. The export has a size limit: what does not fit is left out and named.
 *
 * `readBundle` reads what a service answers `POST /export` with (`src/erasure/bundle.mjs`): a line of JSON per file and its bytes, and last the results.
 */
const fs = require('fs');
const path = require('path');
const { once } = require('events');
const { finished, pipeline } = require('stream/promises');

const MAX_LINE = 64 * 1024;
/** How long a source may give nothing before it is given up, so one that stalls does not hold the installation's one preparation. */
const IDLE_MS = 10 * 60_000;
/** Already compressed: packed as they are. */
const STORED =
  /\.(zip|gz|tgz|bz2|xz|7z|rar|jpe?g|png|gif|webp|heic|mp3|m4a|ogg|mp4|mov|webm|docx|xlsx|pptx|odt)$/i;

const MOST_CHARACTERS = 120;

/** One segment of a name, as every file system takes it: one too long is cut before its extension, which says what opens it. */
const segment = (text) => {
  // eslint-disable-next-line no-control-regex
  const safe = text.replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, ' ');
  const extension =
    safe.length > MOST_CHARACTERS ? (/\.[a-z0-9]{1,10}$/i.exec(safe)?.[0] ?? '') : '';
  return (safe.slice(0, MOST_CHARACTERS - extension.length) + extension)
    .replace(/[. ]+$/, '')
    .trim();
};

/** How many files an export holds, and how many left out are named: a workspace can hold a whole dependency tree. */
const MOST_FILES = 50_000;
const MOST_NAMED = 10_000;

/**
 * @param {string} dir an empty folder
 * @param {{ limit: number, most?: number }} options `limit`: the bytes the export's files may take together; `most`: how many of them
 */
function createStaging(dir, { limit, most = MOST_FILES, from = null }) {
  const files = Array.from(from?.bySource.values() ?? [], (file) => ({
    ...file,
    source: path.join(dir, file.source),
  }));
  const skipped = from?.skipped ?? [];
  const taken = new Set(files.map((file) => file.name.toLowerCase()));
  const folders = new Set(from?.folders);
  /** The file each asked name went to, for what is added to it later. */
  const byName = new Map(files.map((file) => [file.asked, file]));
  const next = new Map();
  let unnamed = from?.unnamed ?? 0;
  let bytes = from?.bytes ?? 0;
  let made = from?.made ?? 0;
  /** What `delta` has not told yet. */
  const changed = new Set();
  let newFolders = [];
  let toldSkipped = skipped.length;

  /** The name `wanted` gets in the archive: its segments made safe, and a number added where another file or folder has it. */
  function place(wanted) {
    const parts = String(wanted)
      .split(/[/\\]+/)
      .map(segment)
      .filter((part) => part !== '' && part !== '.' && part !== '..');
    const last = parts.pop() ?? 'file';
    let folder = '';
    for (const part of parts) {
      let name = `${folder}${part}`;
      while (taken.has(name.toLowerCase())) {
        name += '_';
      }
      if (!folders.has(name.toLowerCase())) {
        folders.add(name.toLowerCase());
        newFolders.push(name.toLowerCase());
      }
      folder = `${name}/`;
    }
    const dot = last.lastIndexOf('.');
    const [stem, extension] = dot > 0 ? [last.slice(0, dot), last.slice(dot)] : [last, ''];
    let name = `${folder}${last}`;
    const key = name.toLowerCase();
    let n = next.get(key) ?? 2;
    for (; taken.has(name.toLowerCase()) || folders.has(name.toLowerCase()); n += 1) {
      name = `${folder}${stem} (${n})${extension}`;
    }
    next.set(key, n);
    taken.add(name.toLowerCase());
    return name;
  }

  const real = () => path.join(dir, String((made += 1)));
  const add = (name, source, size) => {
    const file = { name: place(name), asked: name, source, size };
    files.push(file);
    changed.add(file);
    byName.set(name, file);
    bytes += size;
  };
  const skip = (name, size) => {
    if (skipped.length < MOST_NAMED) {
      skipped.push({ name: String(name), size });
    } else {
      unnamed += 1;
    }
  };
  const full = (size) => files.length >= most || bytes + size > limit;

  async function file(name, content) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    if (full(data.length)) {
      return skip(name, data.length);
    }
    const source = real();
    await fs.promises.writeFile(source, data, { mode: 0o600 });
    add(name, source, data.length);
  }

  /** Writes `readable` to `source`, read to its end whatever becomes of it: its size, and whether it passed the limit. */
  async function drain(source, readable, flags, fits = full) {
    const out = fs.createWriteStream(source, { mode: 0o600, flags });
    /** Listened to from the start: a write that fails (a full disk, the folder removed) is this file's failure, never the process's. */
    const written = finished(out);
    written.catch(() => undefined);
    const idle = setTimeout(() => readable.destroy?.(new Error('no data in time')), IDLE_MS);
    idle.unref?.();
    let size = 0;
    let over = false;
    try {
      for await (const chunk of readable) {
        idle.refresh();
        size += chunk.length;
        over = over || fits(size);
        if (!over && !out.write(chunk)) {
          await once(out, 'drain');
        }
      }
    } finally {
      clearTimeout(idle);
      out.end();
      await written;
    }
    return { size, over };
  }

  /** A file from a stream or an async iterable. */
  async function stream(name, readable) {
    const source = real();
    const { size, over } = await drain(source, readable, 'w');
    if (over) {
      await fs.promises.rm(source, { force: true });
      return skip(name, size);
    }
    add(name, source, size);
  }

  /** More of a file already here; of one that did not fit, nothing. */
  async function append(name, readable) {
    const file = byName.get(name);
    /** More of a file is no new file: the bytes alone bound it. */
    const { size, over } = await drain(
      file?.source ?? '/dev/null',
      readable,
      'a',
      (more) => bytes + more > limit,
    );
    if (file && !over) {
      file.size += size;
      changed.add(file);
      bytes += size;
    } else if (file) {
      await fs.promises.truncate(file.source, file.size);
      skip(name, size);
    }
  }

  /** What changed since the last call, to start from again after a cut (`resumed`, `from`, then `trim`). */
  const delta = () => {
    const told = {
      files: [...changed].map((file) => ({ ...file, source: path.basename(file.source) })),
      folders: newFolders,
      skipped: skipped.slice(toldSkipped),
      unnamed,
      bytes,
      made,
    };
    changed.clear();
    newFolders = [];
    toldSkipped = skipped.length;
    return told;
  };

  /** Drops what was written after the snapshot this staging started from. */
  async function trim() {
    const kept = new Map(files.map((file) => [path.basename(file.source), file.size]));
    for (const entry of await fs.promises.readdir(dir)) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      if (kept.has(entry)) {
        await fs.promises.truncate(path.join(dir, entry), kept.get(entry));
      } else {
        await fs.promises.rm(path.join(dir, entry));
      }
    }
  }

  /** The page about the rest: written whatever the limit, and first in the archive. */
  async function front(name, content) {
    const source = real();
    await fs.promises.writeFile(source, content, { mode: 0o600 });
    files.unshift({ name: place(name), source, size: Buffer.byteLength(content) });
  }

  return {
    files,
    skipped,
    skippedCount: () => skipped.length + unnamed,
    skip,
    file,
    append,
    delta,
    trim,
    front,
    json: (name, value) => file(name, `${JSON.stringify(value, null, 2)}\n`),
    stream,
    left: () => limit - bytes,
  };
}

/** `from` with what one `delta` of a staging added to it: what the next staging starts from. */
function resumed(from, delta) {
  const into = from ?? { bySource: new Map(), folders: [], skipped: [] };
  for (const file of delta.files) {
    into.bySource.set(file.source, file);
  }
  for (const folder of delta.folders) {
    into.folders.push(folder);
  }
  for (const each of delta.skipped) {
    into.skipped.push(each);
  }
  into.unnamed = delta.unnamed;
  into.bytes = delta.bytes;
  into.made = delta.made;
  return into;
}

/** Writes a service's answer into `staging`; answers its results per store. An answer cut anywhere before its last line throws. */
async function readBundle(response, staging, { part, checkpoint } = {}) {
  const chunks = response[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function more() {
    const { value, done } = await chunks.next();
    if (done) {
      throw new Error('the answer was cut');
    }
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
  }
  async function line() {
    let end = buffer.indexOf(10);
    while (end < 0) {
      if (buffer.length > MAX_LINE) {
        throw new Error('the answer is not an export');
      }
      await more();
      end = buffer.indexOf(10);
    }
    const value = JSON.parse(buffer.subarray(0, end).toString('utf8'));
    buffer = buffer.subarray(end + 1);
    return value;
  }
  async function* take(length) {
    let left = length;
    while (left > 0) {
      if (buffer.length === 0) {
        await more();
      }
      const part = buffer.subarray(0, left);
      buffer = buffer.subarray(part.length);
      left -= part.length;
      yield part;
    }
  }
  for (;;) {
    const entry = await line();
    if (entry.end) {
      return entry.end;
    }
    if (typeof entry.part === 'string') {
      part?.(entry.part);
    } else if (entry.at) {
      await checkpoint?.(entry.at);
    } else if (typeof entry.a === 'string' && Number.isSafeInteger(entry.n) && entry.n >= 0) {
      await staging.append(entry.a, take(entry.n));
    } else if (entry.s !== undefined) {
      staging.skip(entry.s, entry.n);
    } else if (typeof entry.f === 'string' && Number.isSafeInteger(entry.n) && entry.n >= 0) {
      await staging.stream(entry.f, take(entry.n));
    } else {
      throw new Error('the answer is not an export');
    }
  }
}

/** The archive of the staged files at `target`, written whole or not at all. */
async function zip(files, target) {
  const { ZipFile } = require('yazl');
  const archive = new ZipFile();
  const part = `${target}.part`;
  /** `on`, not `once`: the archiver may report one failure per file. */
  const failed = new Promise((_resolve, reject) => archive.on('error', reject));
  for (const { name, source } of files) {
    archive.addFile(source, name, { compress: !STORED.test(name), mode: 0o100644 });
  }
  archive.end();
  await Promise.race([
    pipeline(archive.outputStream, fs.createWriteStream(part, { mode: 0o600 })),
    failed,
  ]);
  await fs.promises.rename(part, target);
}

module.exports = { MOST_FILES, createStaging, resumed, readBundle, zip };
