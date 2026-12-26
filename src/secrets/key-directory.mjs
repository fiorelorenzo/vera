import { statSync } from "node:fs";

/**
 * Docker makes a directory where a file it is to mount is missing. Said as what it is, with what to do: nothing here removes a directory on its own.
 * @returns {string | null} the sentence, or null when `file` is not a directory
 */
export function directoryInPlaceOf(file) {
  let found;
  try {
    found = statSync(file);
  } catch {
    return null;
  }
  return found.isDirectory() ? `${file} is a directory, not a key: the key was missing when a container started, and Docker made a directory in its place. Remove it (\`rmdir ${file}\`), then run \`veractl up\`` : null;
}
