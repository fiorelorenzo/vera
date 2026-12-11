// LOR-778: the file a backup is. One encrypted stream, written once and read twice by a restore (a pass that only checks it, then the pass
// that applies it), so that nothing of a machine is touched by an archive that cannot be read to its end.
//
//   "ASBK1\n"  u32be length  header (JSON, plain)  then frames until the end of the file
//   frame      u32be length  ciphertext of up to 1 MiB of the stream + a 16-byte tag      (AES-256-GCM)
//
// The key is the owner's: either a passphrase (scrypt, parameters in the header) or 32 bytes the owner holds (`kdf: "key"`). A frame's nonce is
// a random prefix from the header and the frame's number, its associated data is the digest of the header and one byte that is 1 on the last
// frame only: a frame moved, dropped, repeated or cut off fails its tag, a header changed fails every tag, and a file that ends before a last
// frame is "incomplete", never silently short. The header names no tenant and holds nothing about what is inside.
//
// Inside the encryption is a sequence of records (`type u8, length u32be, payload`): an entry opens (`1`, JSON: what it is), carries bytes
// (`2`), closes (`3`, JSON: how many bytes and their sha-256), and the archive ends (`4`, JSON: how many entries). An entry's bytes are
// whatever its producer wrote: a tar of a directory, a `mongodump` archive, a git export. The container never looks inside them.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { once } from "node:events";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const MAGIC = Buffer.from("ASBK1\n");
const FRAME_BYTES = 1024 * 1024;
const RECORD_BYTES = 256 * 1024;
const TAG_BYTES = 16;
const MAX_HEADER = 4096;
const SCRYPT = { N: 1 << 15, r: 8, p: 1 };
const MAX_SCRYPT_N = 1 << 20;

const REC = { begin: 1, data: 2, end: 3, close: 4 };

/** An archive that cannot be read, with a `code` a caller can branch on: `not_a_backup`, `wrong_secret`, `damaged`, `incomplete`. */
export class ArchiveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ArchiveError";
    this.code = code;
  }
}

/**
 * The secret an archive is written or opened with.
 * @typedef {{ passphrase: string } | { key: Buffer }} Secret
 */

/** The 32-byte key a key file holds (hex, 64 characters, or base64 of 32 bytes). */
export function parseKeyText(text) {
  const value = String(text).trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  const raw = Buffer.from(value, "base64");
  if (raw.length === 32 && raw.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "")) return raw;
  throw new ArchiveError("wrong_secret", "a backup key is 32 random bytes written as 64 hex characters");
}

/** A short public name for a key, to tell two keys apart without showing either. */
export const keyFingerprint = (key) => createHash("sha256").update("assistant-backup-key:").update(key).digest("hex").slice(0, 8);

const scryptAsync = (passphrase, salt, { N, r, p }) =>
  new Promise((resolve, reject) => scrypt(passphrase.normalize("NFKC"), salt, 32, { N, r, p, maxmem: 160 * N * r }, (err, key) => (err ? reject(err) : resolve(key))));

async function keyFor(header, secret) {
  if (header.kdf === "key") {
    if (!secret?.key) throw new ArchiveError("wrong_secret", "this backup is opened with a key file, not a passphrase");
    return secret.key;
  }
  if (header.kdf === "scrypt") {
    if (typeof secret?.passphrase !== "string" || secret.passphrase === "") throw new ArchiveError("wrong_secret", "this backup is opened with a passphrase, not a key file");
    const { N, r, p } = header.params ?? {};
    if (!Number.isInteger(N) || N < 2 || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0 || !Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) {
      throw new ArchiveError("not_a_backup", "the backup's key derivation settings are not valid");
    }
    return scryptAsync(secret.passphrase, Buffer.from(header.salt, "base64"), { N, r, p });
  }
  throw new ArchiveError("not_a_backup", `the backup names a key derivation this version does not know (${String(header.kdf).slice(0, 20)})`);
}

const nonceFor = (prefix, counter) => {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0);
  nonce.writeBigUInt64BE(BigInt(counter), 4);
  return nonce;
};
const aadFor = (headerDigest, last) => Buffer.concat([headerDigest, Buffer.from([last ? 1 : 0])]);

/** The plain header of the file at `path`'s first bytes, or throws `not_a_backup`. Tells a caller whether to ask for a passphrase or a key file. */
export function parseHeader(bytes) {
  if (bytes.length < MAGIC.length + 4 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new ArchiveError("not_a_backup", "this is not a backup made by this product");
  const length = bytes.readUInt32BE(MAGIC.length);
  if (length < 2 || length > MAX_HEADER) throw new ArchiveError("not_a_backup", "this is not a backup made by this product");
  const start = MAGIC.length + 4;
  if (bytes.length < start + length) throw new ArchiveError("incomplete", "the backup ends inside its header");
  const raw = bytes.subarray(start, start + length);
  let header;
  try {
    header = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ArchiveError("not_a_backup", "this is not a backup made by this product");
  }
  if (header?.v !== 1 || typeof header.prefix !== "string" || Buffer.from(header.prefix, "base64").length !== 4) throw new ArchiveError("not_a_backup", "this is not a backup made by this product");
  return { header, raw, end: start + length };
}

/** Whether a backup is opened with a passphrase (`"passphrase"`) or a key file (`"key"`), from the first bytes of the file. */
export const secretKindOf = (bytes) => (parseHeader(bytes).header.kdf === "key" ? "key" : "passphrase");

/**
 * A transform from plain bytes to the encrypted file. Nothing is written until the secret is turned into a key.
 * @param {Secret} secret
 * @param {{ createdAt?: string }} [options]
 */
export async function createEncryptor(secret, { createdAt = new Date().toISOString() } = {}) {
  const prefix = randomBytes(4);
  const header = { v: 1, createdAt, prefix: prefix.toString("base64") };
  if (secret.key) {
    if (secret.key.length !== 32) throw new ArchiveError("wrong_secret", "a backup key is 32 bytes");
    header.kdf = "key";
  } else {
    if (typeof secret.passphrase !== "string" || secret.passphrase.length < 8) throw new ArchiveError("wrong_secret", "a passphrase is at least 8 characters");
    header.kdf = "scrypt";
    header.params = { ...SCRYPT };
    header.salt = randomBytes(16).toString("base64");
  }
  const key = await keyFor(header, secret);
  const headerBytes = Buffer.from(JSON.stringify(header));
  const digest = createHash("sha256").update(headerBytes).digest();
  const lead = Buffer.alloc(MAGIC.length + 4);
  MAGIC.copy(lead, 0);
  lead.writeUInt32BE(headerBytes.length, MAGIC.length);

  let pending = [];
  let pendingBytes = 0;
  let counter = 0;
  let started = false;
  const seal = (plain, last) => {
    const cipher = createCipheriv("aes-256-gcm", key, nonceFor(prefix, counter++));
    cipher.setAAD(aadFor(digest, last));
    const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    const frame = Buffer.alloc(4 + body.length);
    frame.writeUInt32BE(body.length, 0);
    body.copy(frame, 4);
    return frame;
  };
  const take = (n) => {
    const all = pending.length === 1 ? pending[0] : Buffer.concat(pending);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    pending = rest.length ? [rest] : [];
    pendingBytes = rest.length;
    return out;
  };
  const lead_ = () => {
    if (started) return [];
    started = true;
    return [lead, headerBytes];
  };
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        const out = lead_();
        pending.push(chunk);
        pendingBytes += chunk.length;
        while (pendingBytes > FRAME_BYTES) out.push(seal(take(FRAME_BYTES), false));
        for (const piece of out) this.push(piece);
        cb();
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        for (const piece of lead_()) this.push(piece);
        const rest = pendingBytes ? take(pendingBytes) : Buffer.alloc(0);
        this.push(seal(rest, true));
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });
}

/**
 * A transform from the encrypted file to the plain bytes. The header is read from the stream itself. A bad tag on the first frame says the
 * secret is wrong (or the file is not one of ours); on a later frame it says the file is damaged; an end without a last frame says it is incomplete.
 * @param {Secret} secret
 */
export function createDecryptor(secret) {
  let buffer = Buffer.alloc(0);
  let state = "lead";
  let key;
  let prefix;
  let digest;
  let counter = 0;
  let sawLast = false;
  const need = (n) => buffer.length >= n;
  const cut = (n) => {
    const out = buffer.subarray(0, n);
    buffer = buffer.subarray(n);
    return out;
  };
  const open = (body, last) => {
    const decipher = createDecipheriv("aes-256-gcm", key, nonceFor(prefix, counter));
    decipher.setAAD(aadFor(digest, last));
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    try {
      return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]);
    } catch {
      return null;
    }
  };
  return new Transform({
    async transform(chunk, _enc, cb) {
      try {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        for (;;) {
          if (sawLast) {
            if (buffer.length) throw new ArchiveError("damaged", "the backup has bytes after its last frame");
            return cb();
          }
          if (state === "lead") {
            if (buffer.length < MAGIC.length + 4) return cb();
            const parsed = (() => {
              try {
                return parseHeader(buffer);
              } catch (err) {
                if (err.code === "incomplete") return null;
                throw err;
              }
            })();
            if (!parsed) return cb();
            key = await keyFor(parsed.header, secret);
            prefix = Buffer.from(parsed.header.prefix, "base64");
            digest = createHash("sha256").update(parsed.raw).digest();
            cut(parsed.end);
            state = "frames";
          }
          if (!need(4)) return cb();
          const length = buffer.readUInt32BE(0);
          if (length < TAG_BYTES || length > FRAME_BYTES + TAG_BYTES) throw new ArchiveError(counter === 0 ? "wrong_secret" : "damaged", counter === 0 ? "this is not a backup, or the passphrase or key is wrong" : "a frame of the backup is not valid");
          if (!need(4 + length)) return cb();
          cut(4);
          const body = cut(length);
          // Which frame is the last is not written anywhere: it is tried both ways, the tag tells.
          let plain = open(body, false);
          let last = false;
          if (plain === null) {
            plain = open(body, true);
            last = plain !== null;
          }
          if (plain === null) throw new ArchiveError(counter === 0 ? "wrong_secret" : "damaged", counter === 0 ? "the passphrase or key is wrong, or this is not a backup made by this product" : "the backup is damaged: a part of it does not match its checksum");
          counter += 1;
          if (plain.length) this.push(plain);
          if (last) sawLast = true;
        }
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      if (state === "lead" && buffer.length === 0) return cb(new ArchiveError("not_a_backup", "the file is empty"));
      if (!sawLast || buffer.length) return cb(new ArchiveError("incomplete", "the backup is incomplete: it ends before its last frame (a copy that was cut short)"));
      return cb();
    },
  });
}

const record = (type, payload) => {
  const out = Buffer.alloc(5 + payload.length);
  out.writeUInt8(type, 0);
  out.writeUInt32BE(payload.length, 1);
  payload.copy(out, 5);
  return out;
};

/**
 * Writes the entries of one archive to `sink` (a writable: a file, a process's stdin).
 * `add(meta, source)` writes one entry whose bytes come from a readable; `addBuffer` one whose bytes are in memory; `close()` ends the archive.
 * @param {import("node:stream").Writable} sink
 * @param {Secret} secret
 */
export async function createArchiveWriter(sink, secret) {
  const encryptor = await createEncryptor(secret);
  const done = pipeline(encryptor, sink);
  let failure = null;
  done.catch((err) => { failure = err; });
  let entries = 0;
  let closed = false;

  async function put(buf) {
    if (failure) throw failure;
    if (!encryptor.write(buf)) await Promise.race([once(encryptor, "drain"), done]);
    if (failure) throw failure;
  }

  async function add(meta, source) {
    if (closed) throw new Error("archive: it is already closed");
    await put(record(REC.begin, Buffer.from(JSON.stringify(meta))));
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let at = 0; at < buf.length; at += RECORD_BYTES) {
        const piece = buf.subarray(at, at + RECORD_BYTES);
        hash.update(piece);
        bytes += piece.length;
        await put(record(REC.data, piece));
      }
    }
    await put(record(REC.end, Buffer.from(JSON.stringify({ bytes, sha256: hash.digest("hex") }))));
    entries += 1;
    return { bytes };
  }

  return {
    add,
    addBuffer: (meta, buffer) => add(meta, Readable.from([buffer])),
    async close() {
      if (closed) return;
      closed = true;
      await put(record(REC.close, Buffer.from(JSON.stringify({ entries }))));
      encryptor.end();
      await done;
    },
    /** Stops writing after a failure: the sink is destroyed, the partial file is the caller's to remove. */
    abort(err) {
      closed = true;
      encryptor.destroy(err);
      sink.destroy(err);
      done.catch(() => {});
    },
  };
}

class Puller {
  constructor(source) {
    this.iterator = source[Symbol.asyncIterator]();
    this.buffer = Buffer.alloc(0);
    this.ended = false;
  }

  /** Exactly `n` bytes, or null when the stream ended on a record boundary (nothing left at all). */
  async take(n) {
    while (this.buffer.length < n && !this.ended) {
      const { value, done } = await this.iterator.next();
      if (done) this.ended = true;
      else this.buffer = this.buffer.length ? Buffer.concat([this.buffer, value]) : value;
    }
    if (this.buffer.length === 0 && n > 0 && this.ended) return null;
    if (this.buffer.length < n) throw new ArchiveError("damaged", "the backup ends inside a record");
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }
}

/**
 * Reads an archive: `for await (const entry of reader.entries())`, each `entry` is `{ meta, stream }` and its `stream` has to be read to its end
 * (or `await entry.drain()`) before the next entry is asked for. The sha-256 and length an entry closes with are checked as it is read. After
 * the last entry the archive's closing record is checked against the number of entries seen.
 * @param {import("node:stream").Readable} source - the encrypted file.
 * @param {Secret} secret
 */
export function openArchive(source, secret) {
  const plain = source.pipe(createDecryptor(secret));
  source.on("error", (err) => plain.destroy(err));
  const puller = new Puller(plain);
  let seen = 0;
  let finished = false;

  async function* dataOf(state) {
    const hash = createHash("sha256");
    let bytes = 0;
    for (;;) {
      const head = await puller.take(5);
      if (head === null) throw new ArchiveError("damaged", "the backup ends inside an entry");
      const type = head.readUInt8(0);
      const length = head.readUInt32BE(1);
      if (length > RECORD_BYTES * 4) throw new ArchiveError("damaged", "a record of the backup is too long");
      const payload = length ? await puller.take(length) : Buffer.alloc(0);
      if (type === REC.data) {
        hash.update(payload);
        bytes += payload.length;
        yield payload;
        continue;
      }
      if (type !== REC.end) throw new ArchiveError("damaged", "an entry of the backup is not closed properly");
      const closing = JSON.parse(payload.toString("utf8"));
      if (closing.bytes !== bytes || closing.sha256 !== hash.digest("hex")) throw new ArchiveError("damaged", "an entry of the backup does not match its checksum");
      state.closed = true;
      return;
    }
  }

  return {
    async *entries() {
      for (;;) {
        const head = await puller.take(5);
        if (head === null) throw new ArchiveError("incomplete", "the backup ends before its closing record");
        const type = head.readUInt8(0);
        const length = head.readUInt32BE(1);
        if (length > RECORD_BYTES * 4) throw new ArchiveError("damaged", "a record of the backup is too long");
        const payload = length ? await puller.take(length) : Buffer.alloc(0);
        if (type === REC.close) {
          const closing = JSON.parse(payload.toString("utf8"));
          if (closing.entries !== seen) throw new ArchiveError("damaged", "the backup's entry count does not match");
          if ((await puller.take(1)) !== null) throw new ArchiveError("damaged", "the backup has data after its closing record");
          finished = true;
          return;
        }
        if (type !== REC.begin) throw new ArchiveError("damaged", "the backup is not laid out as expected");
        const meta = JSON.parse(payload.toString("utf8"));
        const state = { closed: false };
        const stream = Readable.from(dataOf(state));
        const entry = {
          meta,
          stream,
          async drain() {
            for await (const _ of stream) { /* read and dropped */ }
          },
        };
        yield entry;
        if (!state.closed) await entry.drain();
        seen += 1;
      }
    },
    get finished() {
      return finished;
    },
  };
}

/** Reads a whole entry into memory (a manifest, a small file). */
export async function readEntry(entry, limit = 8 * 1024 * 1024) {
  const parts = [];
  let total = 0;
  for await (const chunk of entry.stream) {
    total += chunk.length;
    if (total > limit) throw new ArchiveError("damaged", "an entry that should be small is too large");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
