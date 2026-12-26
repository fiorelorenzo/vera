// The artifacts published from a chat, as a plan reads them: the store the artifacts service writes, read and never
// written (docs/develop/servers/artifacts.md). Manifests are written whole, so a half-written one is never seen.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const absent = (error) => error.code === "ENOENT" || error.code === "ENOTDIR";

/**
 * @param {string} dir - the installation's artifacts directory (`artifactsDirFor`)
 * @param {object} [deps]
 * @param {string | null} [deps.owner] - the user an artifact with no stamp belongs to
 * @returns {() => Promise<{ slug: string, owner: string | null, conversationId: string, createdAt: string, postedAt: string | null, questions: object[] }[]>}
 */
export function artifactsIn(dir, { owner = null } = {}) {
  return async () => {
    let names;
    try {
      names = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (absent(error)) return [];
      throw error;
    }
    const found = [];
    for (const entry of names) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      let manifest;
      try {
        manifest = JSON.parse(await readFile(join(dir, entry.name, "artifact.json"), "utf8"));
      } catch (error) {
        // Anything else would read as "closed" and take a plan's questions back: the whole pass waits instead.
        if (absent(error) || error instanceof SyntaxError) continue;
        throw error;
      }
      if (typeof manifest?.conversationId !== "string" || !manifest.conversationId) continue;
      found.push({
        slug: entry.name,
        owner: typeof manifest.userId === "string" && manifest.userId ? manifest.userId : owner,
        conversationId: manifest.conversationId,
        createdAt: manifest.createdAt,
        postedAt: typeof manifest.posted?.at === "string" ? manifest.posted.at : null,
        questions: Array.isArray(manifest.questions) ? manifest.questions : [],
      });
    }
    return found;
  };
}
