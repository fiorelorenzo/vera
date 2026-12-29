// The artifacts a person published, in their export (`../../erasure`): each as its files, with its title and the answers given on it. Who it is shared with
// is said as a number, the teams it is shared with by their ids, its public link only as on or off, and one that is somebody else's and shared with them is that person's.
import { join } from "node:path";
import { safeName } from "../../erasure/bundle.mjs";

/** @param {{ store: { dir: string, list: Function, files: Function } }} deps */
export const artifactsExporters = ({ store }) => ({
  async artifacts(person, out) {
    for (const item of await store.list(person)) {
      if (item.role !== "owner") continue;
      const folder = `artifacts/${safeName(item.title)} (${item.slug})`;
      const { slug, title, project, createdAt, question, questions, public: publicLink, share } = item;
      await out.json(`${folder}.json`, { slug, title, project, createdAt, question, questions, publicLink, sharedWith: share.everyone ? "everyone" : share.users.length, ...(share.teams ? { sharedWithTeams: share.teams } : {}) });
      for (const file of await store.files(slug)) await out.copy(`${folder}/${file.path}`, join(store.dir, slug, file.path));
    }
  },
});
