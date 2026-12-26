// `repo_research`: a question about the project's code read by a few readers at once (`research.mjs`), run as the person who asks.
//
// Whose it is, as web research: the research job's model for the person who asked, on their own account or key, asked through the
// websearch service's relay (`model-client.mjs`) with the head's signed identity of audience `code-read` and nothing from an argument.
// The person, the project and the links are the call's; `repositories` and `paths` only narrow them. Each repository is brought to its
// branch's head when the run starts and read at that commit. A run lasts longer than an identity, so the service signs the same one
// again, for itself: to ask the relay, and to ask the access service once more whether the person may still read, so that a link paused
// or removed stops being read within a minute.
//
// A report's findings are kept for a while in memory, for the plan of the chat to take them in by their id (`plan_note`), so no model has
// to copy a commit or a line number. Nothing is written to disk.
import { randomBytes } from "node:crypto";
import { signIdentity } from "../../secrets/identity.mjs";
import { CodeReaderError } from "./errors.mjs";
import { reportMarkdown } from "./report.mjs";
import { runCodeResearch } from "./research.mjs";

/** Runs at once on the service, and of one person: each one is up to a few dozen model calls of their plan. */
export const MAX_RUNS = 3;
export const MAX_QUESTION_CHARS = 2_000;
export const MAX_CONTEXT_CHARS = 4_000;
const MAX_SCOPE = 10;
/** An identity is signed again, and the person's access asked again, when the one held is this old. */
const FRESH_MS = 45_000;
const REPORT_TTL_MS = 24 * 3600_000;
const REPORTS_KEPT = 200;

const bad = (message) => new CodeReaderError("invalid", message);

/** The findings of recent reports, each to the person, project and repository links it was made of. In memory: lost with the process. */
export function createReports({ now = Date.now } = {}) {
  const kept = new Map();
  return {
    put({ userId, project, repositories, findings }) {
      const id = `research-${randomBytes(12).toString("hex")}`;
      kept.set(id, { userId, project, repositories, findings, at: now() });
      if (kept.size > REPORTS_KEPT) kept.delete(kept.keys().next().value);
      return id;
    },
    get(id, { userId, project }) {
      const held = kept.get(id);
      if (!held || held.userId !== userId || held.project !== project || now() - held.at > REPORT_TTL_MS) return null;
      return held;
    },
    /** A project's links changed: a report goes with a link that is not among `keep`, or that is `repository`, or with the project. */
    forget({ project, repository, keep }) {
      for (const [id, held] of kept) {
        const gone = keep ? held.repositories.some((each) => !keep.includes(each)) : repository === undefined || held.repositories.includes(repository);
        if (held.project === project && gone) kept.delete(id);
      }
    },
    /** Drops the reports of one person: how many there were. */
    erasePerson(userId) {
      let count = 0;
      for (const [id, held] of kept) if (held.userId === userId && kept.delete(id)) count += 1;
      return count;
    },
    countPerson: (userId) => [...kept.values()].filter((held) => held.userId === userId).length,
  };
}

/** The identity of the person of a research, signed again by this service for itself. */
const signedAgain = ({ userId, email, voice, project }, key, now) => signIdentity({ uid: userId, email, voice, project, aud: "code-read" }, key, { now });

/**
 * `GET /v1/research/<id>` for the planning service: the person's own report of their chat's project, to the identity the head signed for
 * that service (audience `planning`), which it forwards as it came, and only while they may still read every repository it was made
 * of. Answers true when the request was this one.
 */
export function createReportRoute({ reports, reader, identityKey, authorize, now = Date.now }) {
  async function findingsFor(id, caller) {
    const held = reports.get(id, { userId: caller.userId, project: caller.project });
    if (!held) return null;
    try {
      const links = await reader.links({ project: caller.project, identity: signedAgain(caller, identityKey(), now()) });
      return held.repositories.every((repository) => links.some((link) => link.id === repository && link.state === "ok")) ? held.findings : null;
    } catch (error) {
      if (error.name !== "CodeReaderError") throw error;
      return null;
    }
  }

  return async function handle(req, res) {
    const id = req.method === "GET" ? /^\/v1\/research\/(research-[0-9a-f]{24})$/.exec(req.url)?.[1] : undefined;
    if (!id) return false;
    const who = authorize(req.headers);
    let findings = null;
    let status = who.ok ? 404 : who.status;
    if (who.ok && who.caller.project) {
      try {
        findings = await findingsFor(id, who.caller);
        if (findings) status = 200;
      } catch {
        status = 500;
      }
    }
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(findings ? { findings } : {}));
    return true;
  };
}

/** A folder or a file of a repository, as `paths` names it. */
function scopePath(value) {
  const clean = typeof value === "string" ? value.trim().replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "") : "";
  if (!clean || clean.length > 512 || /[\0\n*?{]/.test(clean) || clean.split("/").some((part) => part === "" || part === "." || part === "..")) throw bad("paths are folders or files of the repositories, such as src/orders");
  return clean;
}

/**
 * @param {object} deps
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant read at each run (a limit changed in Settings applies to the next one).
 * @param {ReturnType<import("./model-client.mjs").createModelClient>} deps.complete one model call through the relay.
 * @param {ReturnType<import("./reader.mjs").createReader>} deps.reader
 * @param {ReturnType<typeof createReports>} deps.reports
 * @param {() => string | null} deps.identityKey
 * @param {object} deps.words `chatStrings(...).codeResearch`
 */
export function createRepoResearch({ tenant: tenantNow, complete, reader, reports, identityKey, words, now = Date.now, log = () => {} }) {
  const running = new Set();

  /**
   * @param {object} session the call's (`tools.mjs`): `project`, `links`, `who`, `caller`, `show`, and `named(name)` and `pin(link, who)`.
   * @param {object} args
   * @param {{ progress?: (message: string) => void, signal?: AbortSignal }} ctx
   * @returns {Promise<{ text: string, research?: { id: string } }>}
   */
  return async function research(session, args, ctx) {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) throw bad("question is required");
    if (question.length > MAX_QUESTION_CHARS) throw bad(`the question is longer than ${MAX_QUESTION_CHARS} characters: state what to find out, and put what is already known in context`);
    const context = typeof args.context === "string" ? args.context.trim() : "";
    if (context.length > MAX_CONTEXT_CHARS) throw bad(`context is longer than ${MAX_CONTEXT_CHARS} characters`);
    for (const key of ["repositories", "paths"]) {
      if (args[key] !== undefined && (!Array.isArray(args[key]) || args[key].length > MAX_SCOPE || args[key].some((each) => typeof each !== "string"))) throw bad(`${key} is a list of at most ${MAX_SCOPE}`);
    }
    const paths = (args.paths ?? []).map(scopePath);
    const asked = args.repositories?.length ? [...new Set(args.repositories.map((name) => session.named(name)))] : session.links;

    const { userId, email, voice } = session.caller;
    const person = { userId, email, voice, project: session.project };
    const startedAt = now();
    if (running.has(userId)) throw new CodeReaderError("busy", "a research of yours is already running: wait for it, or stop it");
    if (running.size >= MAX_RUNS) throw new CodeReaderError("busy", `${MAX_RUNS} researches are running: try again when one has finished`);
    running.add(userId);
    try {
      const tenant = tenantNow();
      // The call's own identity holds for the first minute; after that, the same one signed again, with the links asked again.
      let held = { at: startedAt, who: Promise.resolve(session.who) };
      /** Who is asking, with an identity that still holds and the links as they are for them now. */
      const fresh = () => {
        if (now() - held.at >= FRESH_MS) {
          const asking = { project: session.project, identity: signedAgain(person, identityKey(), now()) };
          held = { at: now(), who: reader.links(asking).then((listed) => ({ ...asking, listed })) };
        }
        return held.who;
      };

      const skipped = asked.filter((link) => link.state !== "ok").map((link) => words.paused(link.fullName));
      const repositories = [];
      for (const link of asked.filter((each) => each.state === "ok")) {
        try {
          // A first copy can take minutes: each link is brought up to date with an identity that holds.
          const pinned = await session.pin(link, await fresh());
          if (pinned.commit) repositories.push({ id: link.id, name: link.fullName, branch: link.branch, commit: pinned.commit });
          else skipped.push(`${link.fullName}: ${pinned.note}`);
        } catch (error) {
          if (error.name !== "CodeReaderError") throw error;
          skipped.push(`${link.fullName}: ${error.message}`);
        }
      }
      if (!repositories.length) throw new CodeReaderError("unavailable", `no repository can be read now: ${skipped.join("; ")}`);

      const at = async (repository, more) => ({ ...(await fresh()), repository: repository.id, commit: repository.commit, ...more });
      const code = {
        tree: async (repository, { path }) => reader.tree(await at(repository, { path: path || undefined })),
        read: async (repository, range) => reader.read(await at(repository, range)),
        usages: async (repository, search) => reader.usages(await at(repository, search)),
        search: async (repository, search) => {
          try {
            return await reader.search(await at(repository, { ...search, regex: true }));
          } catch (error) {
            if (error.code !== "invalid" || !/regular expression/.test(error.message)) throw error;
            return reader.search(await at(repository, { ...search, regex: false }));
          }
        },
      };

      const limits = tenant.codeReader.research;
      let plan = false;
      const result = await runCodeResearch({
        question,
        context,
        repositories,
        paths,
        limits,
        complete: async (request) => {
          const answer = await complete({ ...request, identity: signedAgain(person, identityKey(), now()) });
          plan ||= answer.plan === true;
          return answer;
        },
        code,
        onProgress: ctx.progress ? (state) => ctx.progress(JSON.stringify(state)) : undefined,
        signal: ctx.signal,
        now,
        log: (line) => log({ level: "info", msg: "research", run: line }),
      });
      if (result.stopped) return { text: words.stops.stopped };

      for (const repository of repositories) {
        const cited = result.readers.flatMap((each) => each.claims).filter((claim) => claim.repository === repository.name);
        session.show({ fullName: repository.name }, repository.commit, [...new Set(cited.map((claim) => claim.path))]);
      }
      const report = reportMarkdown(result, { words, question, repositories, skipped, plan });
      const findings = result.readers.flatMap((each) =>
        each.claims.map((claim) => ({ claim: claim.claim, sources: [{ repository: claim.repository, commit: claim.commit, path: claim.path, line: claim.from }], verified: claim.checked })),
      );
      if (!tenant.features.planning || !findings.length) return { text: report };
      const id = reports.put({ userId, project: session.project, repositories: repositories.map((each) => each.id), findings });
      return { text: `${report}\n\nIn a plan, call plan_note once with research: "${id}" to record these findings with their sources.`, research: { id } };
    } finally {
      running.delete(userId);
    }
  };
}
