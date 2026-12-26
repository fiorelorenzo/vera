// The entries of a tar archive (ustar, with a pax header where a name needs one), made from what git's objects hold: nothing on disk is
// read, so no owner, time or link of this machine goes into it.

const BLOCK = 512;
const NAME_BYTES = 100;

const pad = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

function header({ name, size = 0, mode, type, link }) {
  const block = Buffer.alloc(BLOCK);
  const octal = (value, at, length) => block.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at, "latin1");
  name.copy(block, 0, 0, NAME_BYTES);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  block.fill(" ", 148, 156);
  block.write(type, 156, "latin1");
  link?.copy(block, 157, 0, NAME_BYTES);
  block.write("ustar\x0000", 257, "latin1");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

/** One pax record, `<length> <key>=<value>\n`, the length counting itself. */
function record(key, value) {
  const rest = Buffer.concat([Buffer.from(` ${key}=`), value, Buffer.from("\n")]);
  let length = rest.length;
  while (String(length).length + rest.length !== length) length = String(length).length + rest.length;
  return Buffer.concat([Buffer.from(String(length)), rest]);
}

/**
 * What comes before an entry's content. `name` and `link` are the bytes git gave; `type` is "0" (a file) or "2" (a symbolic link).
 * @param {{ name: Buffer, size?: number, mode: number, type: "0" | "2", link?: Buffer }} entry
 */
export function tarHeader(entry) {
  const long = [...(entry.name.length > NAME_BYTES ? [record("path", entry.name)] : []), ...(entry.link?.length > NAME_BYTES ? [record("linkpath", entry.link)] : [])];
  if (long.length === 0) return header(entry);
  const body = Buffer.concat(long);
  return Buffer.concat([header({ name: Buffer.from("pax"), size: body.length, mode: 0o644, type: "x" }), body, pad(body.length), header(entry)]);
}

/** The zeros after a content of `size` bytes, to the next block. */
export const tarPadding = pad;
/** The two empty blocks an archive ends with. */
export const TAR_END = Buffer.alloc(BLOCK * 2);
