// A person's projects in their export (`../../erasure`): pages with their history. A page nobody else wrote a version of, and that holds no line somebody else
// wrote elsewhere in the project (a page moved or copied, a removal taken back), is theirs whole, every version of it; of any other page only the lines they
// added that nobody else had written are theirs, so only those are given. A page is given whole only when it is in a version of theirs.
import { safeName } from "../../erasure/bundle.mjs";

const lower = (text) => String(text ?? "").toLowerCase();
/** A voice or a machine that wrote for somebody is named `<what> for <address>` (`store.mjs`). */
const madeBy = (version, theirs) => theirs.has(lower(version.email)) || theirs.has(lower(version.author.replace(/^.* for /, "")));
const stamp = (version) => `${version.at.replace(/[:.]/g, "-")}-${version.commit.slice(0, 7)}`;
/** A line with a letter or a figure in it, however short (a name, a number); a bare bullet or rule is anybody's. */
const wording = (line) => (/[\p{L}\p{N}]/u.test(line) ? line.trim() : null);

/** What separating a project's lines may hold at once: past it that project is named as left out, and the service goes on. */
const MAX_HELD_CHARS = 32 * 1024 * 1024;

async function giveProject({ store }, id, folder, theirs, out) {
  let holding = 0;
  const holds = (lines) => (holding += lines.reduce((sum, line) => sum + line.length + 32, 0)) <= MAX_HELD_CHARS;
  const versions = await store.versions(id);
  const mine = versions.filter((version) => madeBy(version, theirs));
  if (mine.length === 0) return;
  const others = versions.filter((version) => !madeBy(version, theirs));
  const shared = new Set(others.flatMap((version) => version.paths));
  const elses = new Set();
  for (const version of others) {
    for (const path of version.paths) {
      for (const line of await store.addedLines(id, version.commit, path)) {
        const word = wording(line);
        if (word === null || elses.has(word)) continue;
        if (!holds([word])) return out.skip(`${folder} (too large to separate your lines)`);
        elses.add(word);
      }
    }
  }
  /** What each of their versions added that nobody else wrote, by page; a page where any line of theirs is somebody else's is not whole theirs either. */
  const wrote = [];
  for (const version of [...mine].reverse()) {
    for (const path of version.paths) {
      const lines = await store.addedLines(id, version.commit, path);
      const own = lines.filter((line) => !elses.has(wording(line)));
      if (own.length < lines.length) shared.add(path);
      if (!holds(own)) return out.skip(`${folder} (too large to separate your lines)`);
      wrote.push({ version, path, own });
    }
  }
  const now = new Set((await store.files(id)).map((file) => file.path));
  const added = new Map();
  for (const { version, path, own } of wrote) {
    if (shared.has(path)) {
      if (own.length > 0) added.set(path, `${added.get(path) ?? ""}## ${version.at}\n\n${own.join("\n")}\n\n`);
      continue;
    }
    const content = await store.blobAt(id, version.commit, path);
    if (content !== null) await out.file(`${folder}/history/${path}/${stamp(version)}.md`, content);
  }
  const written = new Set(wrote.map((each) => each.path));
  for (const path of now) if (written.has(path) && !shared.has(path)) await out.file(`${folder}/pages/${path}`, (await store.read(id, path)).content);
  for (const [path, text] of added) await out.file(`${folder}/your lines in shared pages/${path}`, text);
}

/** @param {{ records: { list: Function, teamsOwnedFrom: Function }, store: { ids: Function, versions: Function, files: Function, read: Function, blobAt: Function, addedLines: Function } }} deps */
export const projectsExporters = ({ records, store }) => ({
  async projects({ userId, addresses }, out) {
    const theirs = new Set([userId, ...addresses].map(lower));
    // A project's name is its owner's: one they only wrote in is told apart by its id.
    const named = new Map((await records.list(userId)).filter((record) => record.userId === userId).map((record) => [record.id, record.name]));
    named.set(`frame-${userId}`, "starting pages");
    // What they gave a team is the team's, and goes in its folder whole.
    const given = new Set(await records.teamsOwnedFrom(userId));
    // Every other repository: one they wrote in and can no longer open still holds what they wrote.
    for (const id of store.ids().filter((each) => !given.has(each))) await giveProject({ store }, id, `projects/${named.has(id) ? `${safeName(named.get(id))} (${id})` : `shared project (${id})`}`, theirs, out);
  },
});

/** The pages, as they stand, of what a team owns or everybody reads; what a person made for themselves is in their folder. @param {{ records: { forEveryone: Function }, store: { ids: Function, files: Function, read: Function } }} deps */
export const teamProjectsExporters = ({ records, store }) => ({
  async "team-projects"(_person, out) {
    for (const id of await records.forEveryone(store.ids())) for (const file of await store.files(id)) await out.file(`projects/${id}/${file.path}`, (await store.read(id, file.path)).content);
  },
});
