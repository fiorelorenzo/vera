// What a caller may reach and do. A caller is `{ userId, email, voice? }` from the head's signed identity and nothing else
// (`../../tenant/service-access.mjs`). Every operation starts from the projects that person can read (`records`), narrowed to the
// voice's own for a call through a client voice, so a project outside that reach answers as one that does not exist.
import { ProjectError } from "./store.mjs";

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

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createStore>} deps.store
 * @param {{ list(userId: string): Promise<Array<object>> }} deps.records
 * @param {() => object | null} deps.tenant
 */
export function createProjects({ store, records, tenant }) {
  async function reachable(caller) {
    const current = tenant();
    return (await records.list(caller.userId)).filter((project) => inReach(current, caller, project));
  }

  /** The record of a project the caller reaches, or `not_found`. */
  async function open(caller, id) {
    const project = (await reachable(caller)).find((candidate) => candidate.id === id);
    if (!project) throw new ProjectError("not_found", "no such project");
    return project;
  }

  async function pages(caller, id) {
    const project = await open(caller, id);
    const [files, changes] = await Promise.all([store.files(id), store.lastChanges(id)]);
    return { project, pages: files.map((file) => stamped(file, changes.get(file.path))) };
  }

  async function read(caller, id, path) {
    await open(caller, id);
    const file = await store.read(id, path);
    const [change] = await store.history(id, { path: file.path, limit: 1 });
    return stamped(file, change);
  }

  async function write(caller, id, changes, actor, meta) {
    await open(caller, id);
    return store.write(id, changes, actor, meta);
  }

  async function history(caller, id, options) {
    await open(caller, id);
    return store.history(id, options);
  }

  async function undo(caller, id, commit, actor) {
    await open(caller, id);
    return store.undo(id, commit, actor);
  }

  return { list: reachable, open, pages, read, write, history, undo };
}
