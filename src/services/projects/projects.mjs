// What a caller may reach and do. A caller is `{ userId, email, voice?, machine? }` from the head's signed identity and nothing else
// (`../../tenant/service-access.mjs`). Every operation starts from the projects that person can read (`records`), narrowed to the
// voice's own for a call through a client voice, so a project outside that reach answers as one that does not exist.
import { createHash } from "node:crypto";
import { composeBlock, firstLine, firstLineAt, FROM_OUTSIDE } from "./context.mjs";
import { ProjectError, isPagePath } from "./store.mjs";
import { reachesEveryProject } from "../../tenant/own-voice.mjs";

/** The person's own frame, edited like a project: `/v1/projects/frame/...`. */
export const FRAME = "frame";

/** The machine the head names for an app outside Vera (`services/outside/functions.js`): a reader that starts nothing. */
export const OUTSIDE_CALLER = "outside-app";

/**
 * A call through a voice reaches what is bound to that voice, and the project of the chat it is made from when that one is bound to
 * none (the person filed the chat there); the agent that reaches every project (`reachingVoice`), the person's own machines and the project page (no voice) reach all of the person's.
 */
const inReach = (tenant, caller, project) => !caller.voice || reachesEveryProject(tenant, caller.voice) || project.voice === caller.voice || (project.voice === null && project.id === caller.project);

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

const stamped = (file, change) => ({ ...file, updatedAt: change?.at ?? null, author: change?.author ?? null, actor: change?.actor ?? null, voice: change?.voice ?? null, chat: change?.chat ?? null, commit: change?.commit ?? null, op: change?.op ?? null });

const seedSubject = "start from the frame";
const BRIEF = "brief.md";
/** How long after the owner sends an answer on the question's screen the chat it started may write the brief unasked. */
const ARMED_MS = 60 * 60 * 1000;
/** The head's clock stamps the chat, this one the arming. */
const SKEW_MS = 60 * 1000;
const digest = (words) => createHash("sha256").update(words.trim()).digest("hex");
const MAX_MATCHES = 40;
const READS_AT_ONCE = 8;

/**
 * @param {object} deps
 * @param {ReturnType<import("./store.mjs").createStore>} deps.store
 * @param {{ list(userId: string): Promise<Array<object>>, opening(userId: string, conversationId: string): Promise<{ projectId: string, at: number, text: string } | null> }} deps.records
 * @param {() => Record<string, string | Buffer>} [deps.frame]  the installation's frame
 * @param {ReturnType<import("./proposals.mjs").createProposals>} [deps.proposals]
 * @param {() => boolean} [deps.memory]  whether the installation keeps a memory, whose tags a chat's block then names
 */
export function createProjects({ store, records, tenant = () => null, frame = () => ({}), proposals, removed, memory = () => true, now = Date.now }) {
  async function reachable(caller) {
    const reached = (await records.list(caller.userId)).filter((project) => inReach(tenant(), caller, project));
    // A project that is read again has its pages again, before anything is started in their place.
    for (const project of reached) removed?.restore(project.id);
    return reached;
  }

  /** Whether the person does an owner's things with it: its owner, or a manager of the team that owns it. */
  const runs = (project) => project.access === "owner" || project.access === "manager";

  /** The record of a project the caller reaches, or `not_found`. The person's frame is theirs alone, no voice's and no machine's. */
  async function open(caller, id) {
    if (id === FRAME && !caller.voice && !caller.machine) return { id: `${FRAME}-${caller.userId}`, name: FRAME, description: "", instructions: "", parentId: null, voice: null, userId: caller.userId };
    const project = (await reachable(caller)).find((candidate) => candidate.id === id);
    if (!project) throw new ProjectError("not_found", "no such project");
    return project;
  }

  /** The project a call may change: its owner's, or one shared to be edited. */
  async function openToWrite(caller, id) {
    const project = await open(caller, id);
    if (project.access === "viewer") throw new ProjectError("forbidden", "this project is shared with you to read, not to change");
    // A voice's write here stops on a card in the chat; a machine's agent has no card to stop on.
    if (caller.machine && project.shared) throw new ProjectError("forbidden", "this project is shared, so a paired machine does not write in it: ask for the change in a chat, where the text is shown before it is saved");
    return project;
  }

  /**
   * A repository a project has never had starts from its owner's frame, else the installation's. Someone who only reads it leaves
   * it unstarted, and so does an app outside Vera that only reads.
   */
  async function seed(caller, project, { writing = false } = {}) {
    if (project.access === "viewer" || (caller.machine === OUTSIDE_CALLER && !writing) || store.exists(project.id)) return;
    const own = `${FRAME}-${project.userId}`;
    // A team's project starts from the installation's frame: the pages of whoever it came from are not the team's.
    const mine = project.teamId || project.id === own ? [] : await store.files(own);
    const changes = mine.length
      ? await Promise.all(mine.map(async (file) => ({ path: file.path, content: await store.blob(own, file.version) })))
      : Object.entries(frame()).map(([path, content]) => ({ path, content }));
    if (changes.length === 0) return;
    await store.write(project.id, changes, { kind: "person", email: caller.email }, { subject: seedSubject, op: "frame" }).catch((error) => {
      // Two first openings at once: the second finds the pages already there.
      if (error.code !== "conflict") throw error;
    });
  }

  /**
   * Whether the brief is still the one the project started with: the only change that ever touched it is the one that put the
   * starting pages there. Read from the history, so a brief emptied, deleted or undone back to the frame counts as touched.
   */
  async function briefUntouched(repo) {
    const changes = await store.history(repo, { path: BRIEF, limit: 2 });
    return changes.length === 1 && changes[0].op === "frame";
  }

  /**
   * Whether the first brief is still on offer, which is when the page asks what the project is about: the owner's project, made by them less than a day ago (`firstBriefUntil`),
   * the offer not spent (put aside, or a proposed brief answered), no sub-project shared (its members read this brief, and would
   * get it with no card), and the brief untouched. The offer alone writes nothing (`armedFirstBrief`).
   */
  async function firstBriefOpen(project) {
    if (!runs(project) || !(project.firstBriefUntil > now()) || proposals?.firstBriefSpent(project.id)) return false;
    if ((await records.list(project.userId)).some((child) => child.parentId === project.id && child.shared)) return false;
    return briefUntouched(project.id);
  }

  /**
   * The words the owner just sent from the question's screen, while the offer stands. Only this lets a write skip the proposal:
   * a schedule or a round never answers there, so it only proposes. Sent again, the new words and their hour replace the old.
   */
  async function armFirstBrief(caller, id, words) {
    const project = await open(caller, id);
    if (caller.voice || caller.machine || !(await firstBriefOpen(project))) throw new ProjectError("forbidden", "this project's first brief is not on offer");
    if (typeof words !== "string" || !words.trim()) throw new ProjectError("invalid", "words is the answer sent, as text");
    proposals.armFirstBrief(project.id, { words: digest(words), at: now() });
  }

  /** What the owner armed, while its hour and the offer last; else null. */
  async function armedFirstBrief(project) {
    const armed = proposals?.firstBriefArmed(project.id);
    return armed && now() - armed.at < ARMED_MS && (await firstBriefOpen(project)) ? armed : null;
  }

  /** Whether this chat is the one the armed answer started: begun since, filed in the project, and opening with those words. */
  async function startedBy(caller, project, armed, conversationId) {
    const opening = conversationId ? await records.opening(caller.userId, conversationId) : null;
    return opening !== null && opening.projectId === project.id && opening.at >= armed.at - SKEW_MS && digest(opening.text) === armed.words;
  }

  /** The owner put the question aside: the offer is over for good. */
  async function putFirstBriefAside(caller, id) {
    const project = await open(caller, id);
    if (!runs(project)) throw new ProjectError("forbidden", "only the project's owner puts its first question aside");
    proposals?.spendFirstBrief(project.id);
  }

  /**
   * The one write of a brief that is not a proposal: the first, from what its owner just said the project is about. Only through a
   * voice, in a chat of that project (both from the signed identity), while `armedFirstBrief`, and from the chat the armed answer
   * started (`conversationId` is the head's, sent beside the call: no argument reaches it). The write is on the version read before
   * those checks, so of two at once one is refused.
   */
  async function writeFirstBrief(caller, id, content, actor, conversationId) {
    const project = await openToWrite(caller, id);
    const refused = () => new ProjectError("invalid", "the brief changes only when the person accepts: use propose_brief_change");
    if (!caller.voice || caller.machine || caller.project !== project.id) throw refused();
    await seed(caller, project, { writing: true });
    const base = (await store.files(project.id)).find((file) => file.path === BRIEF)?.version;
    const armed = await armedFirstBrief(project);
    if (!armed || !(await startedBy(caller, project, armed, conversationId))) throw refused();
    return store.write(project.id, [{ path: BRIEF, content, base }], actor);
  }

  /** The brief of a project and of the one it sits under, which a sub-project reads. */
  async function brief(caller, id) {
    const all = await reachable(caller);
    const project = await open(caller, id);
    const textAt = async (repo) => textOf((await store.read(repo, "brief.md").catch(() => ({ content: Buffer.alloc(0) }))).content) ?? "";
    // The parent's brief is read by its child's readers, whatever voice the parent is bound to and whoever it is shared with.
    const parent = project.parentId ? (await records.list(project.userId)).find((candidate) => candidate.id === project.parentId) : undefined;
    return {
      brief: await textAt(project.id),
      parent: parent ? { id: parent.id, name: parent.name, brief: await textAt(parent.id), reachable: all.some((candidate) => candidate.id === parent.id) } : null,
    };
  }

  /**
   * A page's first line by its version: the content of a version never changes, so neither does its line. One an app outside Vera
   * wrote is not carried into a chat's instructions: what stands there says whose it is.
   */
  const lines = new Map();
  async function lineOf(repo, file) {
    if (!isPagePath(file.path)) return null;
    const key = `${repo}\0${file.path}\0${file.version}`;
    let line = lines.get(key);
    if (line === undefined) {
      const text = textOf(await store.blob(repo, file.version)) ?? "";
      const at = firstLineAt(text);
      const outside = at > 0 && (await store.machineOfLine(repo, file.path, at)) === OUTSIDE_CALLER;
      line = outside ? FROM_OUTSIDE : firstLine(text);
      if (lines.size > 5000) lines.clear();
      lines.set(key, line);
    }
    return line;
  }

  /** Whether an app outside Vera created the page: asked once a version, which is when a page can have been made anew. */
  const made = new Map();
  async function fromApp(repo, file) {
    const key = `${repo}\0${file.path}\0${file.version}`;
    let answer = made.get(key);
    if (answer === undefined) {
      answer = (await store.machineOfPage(repo, file.path)) === OUTSIDE_CALLER;
      if (made.size > 5000) made.clear();
      made.set(key, answer);
    }
    return answer;
  }

  /** Every page with its first line, a few reads at a time: each is a `git` process, and a project holds up to 2,000 pages. */
  async function linesOf(repo, files) {
    const out = [];
    for (let at = 0; at < files.length; at += READS_AT_ONCE) {
      out.push(...(await Promise.all(files.slice(at, at + READS_AT_ONCE).map(async (file) => ({ path: file.path, line: await lineOf(repo, file), fromApp: await fromApp(repo, file) })))));
    }
    return out;
  }

  /** The block a chat of this project carries (`context.mjs`). Reading it never starts a project's pages. */
  async function context(caller, id, { tools = false } = {}) {
    const project = await open({ ...caller, project: id }, id);
    const files = await store.files(project.id);
    const textAt = async (path) => {
      const file = files.find((candidate) => candidate.path === path);
      return file ? (textOf(await store.blob(project.id, file.version)) ?? "") : "";
    };
    const { parent } = await brief({ ...caller, voice: undefined }, id);
    return composeBlock({
      project,
      brief: await textAt("brief.md"),
      status: await textAt("status.md"),
      parent,
      pages: await linesOf(project.id, files),
      tools,
      memory: memory(),
      firstBrief: tools && (await armedFirstBrief(project)) !== null,
    });
  }

  async function pages(caller, id) {
    const project = await open(caller, id);
    await seed(caller, project);
    const [files, changes] = await Promise.all([store.files(project.id), store.lastChanges(project.id)]);
    return { project, pages: files.map((file) => stamped(file, changes.get(file.path))), firstBrief: await firstBriefOpen(project) };
  }

  async function read(caller, id, path) {
    const project = await open(caller, id);
    const file = await store.read(project.id, path);
    const [change] = await store.history(project.id, { path: file.path, limit: 1 });
    const outside = isPagePath(file.path) && (await store.writtenIn(project.id, file.path, OUTSIDE_CALLER));
    return { ...stamped(file, change), ...(outside ? { fromApp: true } : {}) };
  }

  /* What a new page from an app may be called: its path is read by others. */
  const SLUG = /^(?:[a-z0-9-]{1,40}\/){0,2}[a-z0-9-]{1,40}\.(?:md|txt)$/;

  async function write(caller, id, changes, actor, meta) {
    const project = await openToWrite(caller, id);
    await seed(caller, project, { writing: true });
    if (caller.machine === OUTSIDE_CALLER) {
      const held = new Set((await store.files(project.id)).map((file) => file.path));
      if (changes.some((change) => !held.has(change.path) && !SLUG.test(change.path))) throw new ProjectError("invalid", "a new page from outside Vera is named by a short slug, such as drafts/reply.md");
    }
    return store.write(project.id, changes, actor, meta);
  }

  async function history(caller, id, options) {
    return store.history((await open(caller, id)).id, options);
  }

  async function undo(caller, id, commit, actor) {
    return store.undo((await openToWrite(caller, id)).id, commit, actor);
  }

  /**
   * Every line of the reachable pages that holds all of the words, or of one project's with `id`. A plain scan of the text pages:
   * there is no index (docs/develop/decisions.md, "Projects").
   */
  async function search(caller, query, id) {
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return { matches: [], more: false };
    const within = id ? [await open(caller, id)] : await reachable(caller);
    const matches = [];
    for (const project of within) {
      for (const file of await store.files(project.id)) {
        if (!isPagePath(file.path)) continue;
        const rows = (textOf(await store.blob(project.id, file.version)) ?? "").split("\n");
        for (const [index, row] of rows.entries()) {
          const lower = row.toLowerCase();
          if (!words.every((word) => lower.includes(word))) continue;
          if (matches.length === MAX_MATCHES) return { matches, more: true };
          const outside = (await store.machineOfLine(project.id, file.path, index + 1)) === OUTSIDE_CALLER;
          matches.push({ project: project.id, path: file.path, line: index + 1, text: row.length > 300 ? `${row.slice(0, 299)}…` : row, ...(outside && caller.machine !== OUTSIDE_CALLER ? { fromApp: true } : {}) });
        }
      }
    }
    return { matches, more: false };
  }

  /** A new note under `notes/`, never over another one. */
  async function addNote(caller, id, { title, content, date }, actor) {
    const project = await openToWrite(caller, id);
    await seed(caller, project, { writing: true });
    const slug = title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "note";
    const named = caller.machine === OUTSIDE_CALLER ? slug.replace(/[^a-z0-9-]+/g, "").slice(0, 28).replace(/^-+|-+$/g, "") || "note" : slug;
    const taken = new Set((await store.files(project.id)).map((file) => file.path));
    let path = `notes/${date}-${named}.md`;
    for (let n = 2; taken.has(path); n += 1) path = `notes/${date}-${named}-${n}.md`;
    const text = content.startsWith("#") ? content : `# ${title}\n\n${content}`;
    const written = await store.write(project.id, [{ path, content: text.endsWith("\n") ? text : `${text}\n` }], actor);
    return { ...written, path };
  }

  /** A voice's change to the brief waits for a person. */
  async function propose(caller, id, { path, content, reason }, actor) {
    const project = await openToWrite(caller, id);
    await seed(caller, project);
    const current = (await store.files(project.id)).find((file) => file.path === path);
    return proposals.add(project.id, { path, content, reason: reason ?? "", base: current?.version ?? null, actor });
  }

  /** What one person's chat proposed is that person's to see: members do not read each other's chats. */
  const theirs = (caller) => (proposal) => !proposal.for || proposal.for === caller.userId;

  /** What waits is text nobody accepted yet, from a voice's chat: who may only read the project does not see it. */
  async function pending(caller, id) {
    const project = await open(caller, id);
    return project.access === "viewer" ? [] : proposals.list(project.id).filter(theirs(caller));
  }

  /** A line from a chat goes after what the page holds now, under its date, so it never writes over a later change. */
  async function append(projectId, { path, entry, date }, actor) {
    const file = (await store.files(projectId)).find((candidate) => candidate.path === path);
    const before = file ? (textOf(await store.blob(projectId, file.version)) ?? "").trimEnd() : `# ${path.slice(0, -3)}`;
    const gap = before.slice(before.lastIndexOf("\n") + 1).startsWith("- ") ? "\n" : "\n\n";
    return store.write(projectId, [{ path, content: `${before}${gap}- ${date}: ${entry}\n`, base: file?.version ?? null }], actor, { op: "accept" });
  }

  /**
   * The person's yes or no. A yes writes the page under their name, on the version the proposal was made from: a page changed since
   * is not written over, and the proposal stays for them to read against it.
   */
  async function decide(caller, id, proposalId, accept, actor) {
    const project = await openToWrite(caller, id);
    const proposal = proposals.get(project.id, proposalId);
    if (!theirs(caller)(proposal)) throw new ProjectError("not_found", "no such proposal");
    let written = null;
    if (accept && proposal.kind === "entry") written = await append(project.id, proposal, actor);
    else if (accept) written = await store.write(project.id, [{ path: proposal.path, content: proposal.content, base: proposal.base }], actor, { op: "accept" });
    /* Yes or no to a proposed brief, the person has decided what the brief is: nothing writes it unasked after that. */
    if (proposal.kind !== "entry" && proposal.path === BRIEF) proposals.spendFirstBrief(project.id);
    proposals.remove(project.id, proposal.id);
    return { accepted: accept, commit: written?.commit ?? null };
  }

  /**
   * A project the head says was deleted: its pages, history and proposals go at once, with no undo. Its database decides, never the call.
   * How many folders went.
   */
  async function removeGone(id) {
    if (!(await records.gone([id]))?.includes(id)) return 0;
    const had = await store.destroy(id);
    proposals?.destroy(id);
    await removed?.destroy(id);
    return had ? 1 : 0;
  }

  return { list: reachable, open, pages, read, brief, context, write, writeFirstBrief, armFirstBrief, putFirstBriefAside, history, undo, search, addNote, propose, pending, decide, removeGone };
}
