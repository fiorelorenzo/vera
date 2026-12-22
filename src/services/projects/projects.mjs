// What a caller may reach and do. A caller is `{ userId, email, voice? }` from the head's signed identity and nothing else
// (`../../tenant/service-access.mjs`). Every operation starts from the projects that person can read (`records`), narrowed to the
// voice's own for a call through a client voice, so a project outside that reach answers as one that does not exist.
import { ProjectError } from "./store.mjs";

/** The person's own frame, edited like a project: `/v1/projects/frame/...`. */
export const FRAME = "frame";

/** The voices that reach every project of the person: the chat voice, the one that hands work to the others. */
export const isGeneralist = (tenant, voice) => (tenant?.voices ?? []).some((v) => v.id === voice && (v.id === "chat" || v.subagents !== undefined));

/** A call through a voice reaches what is bound to that voice; the chat voice, the pages and a person's machine reach all of the person's. */
const inReach = (tenant, caller, project) => !caller.voice || isGeneralist(tenant, caller.voice) || project.voice === caller.voice;

const utf8 = new TextDecoder("utf-8", { fatal: true });
/** The bytes as text, or null for a document that is not text. */
export function textOf(content) {
  if (content.includes(0)) return null;
  try {
    return utf8.decode(content);
  } catch {
    return null;
  }
}

const stamped = (file, change) => ({ ...file, updatedAt: change?.at ?? null, author: change?.author ?? null, actor: change?.actor ?? null, voice: change?.voice ?? null, chat: change?.chat ?? null, commit: change?.commit ?? null });

const seedSubject = "start from the frame";

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createStore>} deps.store
 * @param {{ list(userId: string): Promise<Array<object>> }} deps.records
 * @param {() => object | null} deps.tenant
 * @param {() => Record<string, string | Buffer>} [deps.frame]  the installation's frame
 */
export function createProjects({ store, records, tenant, frame = () => ({}) }) {
  async function reachable(caller) {
    const current = tenant();
    return (await records.list(caller.userId)).filter((project) => inReach(current, caller, project));
  }

  /** The record of a project the caller reaches, or `not_found`. The person's frame is theirs alone and no voice's. */
  async function open(caller, id) {
    if (id === FRAME && !caller.voice) return { id: `${FRAME}-${caller.userId}`, name: FRAME, description: "", instructions: "", parentId: null, voice: null, userId: caller.userId };
    const project = (await reachable(caller)).find((candidate) => candidate.id === id);
    if (!project) throw new ProjectError("not_found", "no such project");
    return project;
  }

  /** A repository a project has never had starts from the person's frame, else the installation's. */
  async function seed(caller, project) {
    if (store.exists(project.id)) return;
    const own = `${FRAME}-${caller.userId}`;
    const mine = project.id === own ? [] : await store.files(own);
    const changes = mine.length
      ? await Promise.all(mine.map(async (file) => ({ path: file.path, content: await store.blob(own, file.version) })))
      : Object.entries(frame()).map(([path, content]) => ({ path, content }));
    if (changes.length === 0) return;
    await store.write(project.id, changes, { kind: "person", email: caller.email }, { subject: seedSubject, op: "frame" }).catch((error) => {
      // Two first openings at once: the second finds the pages already there.
      if (error.code !== "conflict") throw error;
    });
  }

  /** The brief of a project and of the one it sits under, which a sub-project reads. */
  async function brief(caller, id) {
    const all = await reachable(caller);
    const project = await open(caller, id);
    const textAt = async (repo) => textOf((await store.read(repo, "brief.md").catch(() => ({ content: Buffer.alloc(0) }))).content) ?? "";
    // The parent's brief is read by its child's readers, whatever voice the parent is bound to.
    const parent = project.parentId ? (await records.list(caller.userId)).find((candidate) => candidate.id === project.parentId) : undefined;
    return {
      brief: await textAt(project.id),
      parent: parent ? { id: parent.id, name: parent.name, brief: await textAt(parent.id), reachable: all.some((candidate) => candidate.id === parent.id) } : null,
    };
  }

  async function pages(caller, id) {
    const project = await open(caller, id);
    await seed(caller, project);
    const [files, changes] = await Promise.all([store.files(project.id), store.lastChanges(project.id)]);
    return { project, pages: files.map((file) => stamped(file, changes.get(file.path))) };
  }

  async function read(caller, id, path) {
    const project = await open(caller, id);
    const file = await store.read(project.id, path);
    const [change] = await store.history(project.id, { path: file.path, limit: 1 });
    return stamped(file, change);
  }

  async function write(caller, id, changes, actor, meta) {
    const project = await open(caller, id);
    await seed(caller, project);
    return store.write(project.id, changes, actor, meta);
  }

  async function history(caller, id, options) {
    return store.history((await open(caller, id)).id, options);
  }

  async function undo(caller, id, commit, actor) {
    return store.undo((await open(caller, id)).id, commit, actor);
  }

  return { list: reachable, open, pages, read, brief, write, history, undo };
}
