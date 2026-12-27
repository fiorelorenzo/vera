// A person's workspace in their export (`../../erasure`): the files of each voice's folder as they are, what is still in the trash, what was saved in a desktop and not copied back (its
// draft, while it is kept), and the addresses their sandbox runs reached. Not the home of those runs: a run keeps there the tools it fetched and may keep a key it used.
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { shownName } from "./desktop-copy.mjs";
import { createDrafts } from "./desktop-drafts.mjs";
import { DRAFT_DIR } from "./desktop-shape.mjs";

const folders = async (dir) =>
  (await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

/** @param {{ dir: string, egress?: () => ({ logs: Function } | null) }} deps */
export const workspaceExporters = ({ dir, egress = () => null }) => ({
  async files({ userId }, out) {
    const person = join(dir, "people", `u-${userId}`);
    await out.tree("files", join(person, "files"));
    for (const voice of await folders(join(person, "trash"))) {
      for (const slot of await folders(join(person, "trash", voice))) {
        const path = join(person, "trash", voice, slot);
        const was = await readFile(join(path, "meta.json"), "utf8").then(JSON.parse, () => null);
        const name = `files/deleted/${voice}/${slot}/${was?.path ?? "item"}`;
        // What was thrown away may be a link a run made: it is neither followed nor given.
        const item = await lstat(join(path, "item")).catch(() => null);
        if (item?.isDirectory()) await out.tree(name, join(path, "item"));
        else if (item?.isFile()) await out.copy(name, join(path, "item"));
      }
    }
    const owned = join(dir, DRAFT_DIR, `u-${userId}`);
    for (const tenantId of await folders(owned)) {
      const drafts = createDrafts({ dir, tenantId });
      for (const voice of await folders(join(owned, tenantId))) {
        const draft = await drafts.read({ userId, voice });
        const content = draft && (await drafts.content({ userId, voice }, draft));
        if (content) await out.file(`files/not copied back/${voice}/${shownName(draft.name)}`, content);
      }
    }
  },
  async "sandbox-logs"({ userId }, out) {
    const service = egress();
    if (!service) return;
    const answer = await service.logs({ userId });
    if (!answer.ok) throw new Error(answer.error);
    for (const log of answer.logs) await out.file(`sandbox logs/${log.name}`, log.text);
  },
});
