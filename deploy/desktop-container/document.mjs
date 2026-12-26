// What LibreOffice opens in a desktop, read from the two variables a caller may set at `docker run`:
//   DESKTOP_DOCUMENT   a file inside the container's document directory, by its path (relative to it, or absolute)
//   DESKTOP_APP        an empty document of a kind instead: writer (the default), calc or impress
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

const KINDS = new Set(["writer", "calc", "impress"]);

/** The LibreOffice argument that opens what `env` asks for. Throws, with a sentence, for anything else. */
export function documentArgument(env, directory) {
  const { DESKTOP_DOCUMENT: file, DESKTOP_APP: app } = env;
  if (file && app) throw new Error("set DESKTOP_DOCUMENT or DESKTOP_APP, not both");
  if (!file) {
    const kind = app || "writer";
    if (!KINDS.has(kind)) throw new Error(`DESKTOP_APP is one of ${[...KINDS].join(", ")}`);
    return `--${kind}`;
  }
  let path;
  try {
    path = realpathSync(resolve(directory, file));
  } catch (err) {
    throw new Error(`DESKTOP_DOCUMENT ${file} ${err.code === "ENOENT" ? `does not exist in ${directory}` : `cannot be read (${err.code})`}`);
  }
  if (!path.startsWith(`${realpathSync(directory)}${sep}`) || !statSync(path).isFile()) throw new Error(`DESKTOP_DOCUMENT ${file} is not a file inside ${directory}`);
  try {
    accessSync(path, constants.R_OK);
  } catch (err) {
    throw new Error(`DESKTOP_DOCUMENT ${file} cannot be read (${err.code})`);
  }
  return path;
}
