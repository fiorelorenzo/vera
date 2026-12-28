// applying a change. After a commit the service builds a plan from the restart class of what changed, and runs it
// one step at a time through an executor, in order, one job at a time (two applies never run over each other). The job is a
// file the head polls: which steps ran, how each ended, what the last of its output said (credential-shaped text removed).
//
//   live      nothing to do: it is read the next time it is used. People added to roles (`access`) are written where the head
//             reads them and given their head role (`veractl apply --class access`), with nothing restarted
//   sync      `veractl apply --class sync`  (agents, then the head restarts), and the roles when roles changed
//   service   restart the named services
//   render    `veractl apply --class render --skip-sync` (= `veractl up` up to the head running what was rendered), the services a feature switch added or took away, the named
//             services restarted, then `veractl apply --class sync`: the sync asks the head for every server's tools, and a service that reads
//             the tenant once at start (the browser broker, which a new browser's tools need) has to run the change by then
//   rebuild   baked into the head's image. `settings.rebuild: queue` renders what can be rendered and says the image must be
//             rebuilt; `run` builds it, then renders
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_IMAGE_FAILED, DESKTOP_IMAGE_NO_ROOM } from "../../install/desktop-image.mjs";

const KEEP = 60;
/** The restart classes, the lighter first. */
const CLASSES = ["live", "sync", "service", "render"];
const OWN_SERVICE = "settings";
const DOCTOR = { kind: "apply", class: "doctor" };
const RENDER = { kind: "apply", class: "render", roles: false, doctor: false, sync: false };

/**
 * The steps for a restart class. `roles` adds the roles sync; `pictures` says a voice's still picture changed, which a class that
 * syncs nothing then draws and uploads with nothing restarted; `rebuild` is `queue` or `run`; `enable` and `disable` are the
 * services a feature switch adds or takes away (`feature-services.mjs`), started, or stopped and removed, by the `services` step. `doctor: false` leaves the
 * closing doctor out of a render: a Telegram key saved before anybody signed in renders and starts everything, and the doctor would fail on the one
 * thing that is not there yet, the login the person makes next.
 */
export function planFor(request) {
  const plan = basePlan(request);
  const { enable = [], disable = [] } = request;
  if ((enable.length > 0 || disable.length > 0) && !plan.some((s) => s.kind === "services")) {
    // A switch for a service changed under a class that does not render: still start or remove the service, before any restart.
    const at = plan.findIndex((s) => s.kind === "restartService");
    plan.splice(at === -1 ? plan.length : at, 0, { kind: "services", enable, disable });
  }
  return plan;
}

function basePlan({ restart, services = [], roles = false, access = false, pictures = false, rebuild = "queue", enable = [], disable = [], doctor = true }) {
  if (access && restart === "live") return [{ kind: "apply", class: "access" }];
  // Restarting the Settings service from a job it is running would end the job: the operator does that one.
  const gone = new Set([...disable, OWN_SERVICE]);
  const restarts = services.filter((service) => !gone.has(service)).map((service) => ({ kind: "restartService", service }));
  const toggle = { kind: "services", enable, disable };
  // A roles sync is an agent sync, which draws and uploads the pictures on its way.
  const agents = roles ? [{ kind: "apply", class: "sync", roles: true }] : pictures ? [{ kind: "apply", class: "pictures" }] : [];
  switch (restart) {
    case "live":
      return agents;
    case "sync":
      return [{ kind: "apply", class: "sync", roles }];
    case "service":
      return [...restarts, ...agents];
    // The doctor is the last step, after the services a feature switch added are started: run inside `up` it would report
    // the new service inactive and fail a change that is fine. The sync comes after the restarts: run inside `up` it asked the head
    // for a new browser's tools while the broker still ran the old tenant, and failed the change (measured renaming a browser, 2026-11-21).
    case "render":
      return [{ ...RENDER }, toggle, ...restarts, { kind: "apply", class: "sync", roles }, ...(doctor ? [DOCTOR] : [])];
    case "rebuild":
      return [...(rebuild === "run" ? [{ kind: "rebuild" }] : []), { ...RENDER }, toggle, ...restarts, { kind: "apply", class: "sync", roles }, DOCTOR];
    default:
      throw new Error(`unknown restart class ${restart}`);
  }
}

const label = (step) => (step.kind === "apply" ? `apply:${step.class}${step.roles ? "+roles" : ""}${step.doctor === false ? " (no doctor)" : ""}${step.sync === false ? " (no sync)" : ""}` : step.kind === "restartService" ? `restart:${step.service}` : step.kind === "services" ? `services (+${step.enable.length} -${step.disable.length})` : step.kind);

/**
 * @param {{ dir: string, executor: { run(step: object): Promise<{ok: boolean, code: number|null, output: string}> }, now?: () => Date, rebuild?: "queue"|"run" }} options
 */
export function createJobs({ dir, executor, now = () => new Date(), rebuild = "queue", hold = () => () => {} }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let chain = Promise.resolve();
  /** By job id: what checks a job's change once it is applied (`enqueue`'s `after`). In memory only: it holds what the check puts back. */
  const checks = new Map();
  /** By job id: the members' own jobs still waiting their turn (`enqueue`'s `batch`), which are applied together. */
  const waiting = new Map();

  const fileOf = (id) => join(dir, `${id}.json`);
  const save = (job) => {
    const tmp = `${fileOf(job.id)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, fileOf(job.id));
  };
  const read = (id) => (/^[0-9a-z-]+$/.test(id) && existsSync(fileOf(id)) ? JSON.parse(readFileSync(fileOf(id), "utf8")) : null);

  // A service that stopped while a job was queued or running left it unfinished: say so rather than show it running forever.
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const job = read(name.slice(0, -5));
    if (job && (job.status === "queued" || job.status === "running")) {
      job.status = "failed";
      job.message = "the Settings service stopped before this finished; the change is saved, apply it again";
      job.finishedAt = now().toISOString();
      save(job);
    }
  }

  function prune() {
    const names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
    for (const name of names.slice(0, Math.max(0, names.length - KEEP))) rmSync(join(dir, name), { force: true });
  }

  /**
   * A guarded job's check, after its steps. `applied` is false when a step before the closing doctor failed. A check that answers something put the earlier
   * settings back: the job failed, and `guard` says why.
   */
  async function verify(job, check, failed) {
    let outcome;
    try {
      outcome = await check({ applied: failed === undefined || failed.spec.class === "doctor" });
    } catch (err) {
      outcome = { code: "apply", reason: String(err.message ?? err).slice(0, 300), reverted: false };
    }
    job.guard = outcome ?? { reverted: false };
    if (!outcome) return;
    job.status = "failed";
    job.message = `${outcome.reverted ? "The earlier settings were put back" : "The earlier settings could not be put back"}: ${outcome.reason}`;
  }

  /** A job changes the installation from its first step to the check that follows it: `hold` says so, and takes it back. */
  async function execute(job) {
    // Applied already, with a job that was ahead of it.
    if (job.status !== "queued") return;
    const done = hold();
    try {
      await run(job);
    } finally {
      done();
    }
  }

  /**
   * `job` and, when it is a member's own, every other member's own that waits: one plan for all of them, so one restart. Each keeps its id and reads the same
   * steps and end. A step reads the configuration as it is when it runs, which every waiting change is already in.
   */
  function gather(job) {
    if (!waiting.delete(job.id)) return [job];
    const together = [job, ...waiting.values()];
    waiting.clear();
    if (together.length === 1) return together;
    const request = together.reduce((all, each) => ({
      restart: CLASSES.indexOf(each.restart) > CLASSES.indexOf(all.restart) ? each.restart : all.restart,
      services: [...new Set([...all.services, ...each.services])],
      roles: all.roles || each.roles,
      pictures: all.pictures || each.pictures,
      // What the later change asked for a service wins over an earlier one.
      enable: [...all.enable.filter((name) => !each.disable.includes(name)), ...each.enable],
      disable: [...all.disable.filter((name) => !each.enable.includes(name)), ...each.disable],
      doctor: all.doctor && each.doctor,
    }));
    Object.assign(job, request, { steps: stepsFor(request) });
    return together;
  }

  const stepsFor = (request) => planFor({ ...request, rebuild }).map((spec) => ({ label: label(spec), spec, status: "pending" }));

  async function run(job) {
    const together = gather(job);
    /** Writes the job, and what it reads the same into every job applied with it. */
    const record = () => {
      save(job);
      for (const other of together.slice(1)) {
        const { status, steps, startedAt, finishedAt, message, reason } = job;
        Object.assign(other, { status, steps, startedAt, finishedAt, message, ...(reason ? { reason } : {}) });
        save(other);
      }
    };
    job.status = "running";
    job.startedAt = now().toISOString();
    record();
    for (const step of job.steps) {
      step.status = "running";
      step.startedAt = now().toISOString();
      record();
      let result;
      try {
        result = await executor.run(step.spec);
      } catch (err) {
        result = { ok: false, code: null, output: String(err.message ?? err) };
      }
      step.endedAt = now().toISOString();
      step.status = result.ok ? "ok" : "failed";
      step.code = result.code;
      step.output = result.output;
      if (!result.ok) {
        job.status = "failed";
        const output = String(result.output);
        if (output.includes(DESKTOP_IMAGE_FAILED)) job.reason = output.includes(DESKTOP_IMAGE_NO_ROOM) ? "desktop-image-room" : "desktop-image";
        job.message = `${step.label} failed${result.code === null ? "" : ` (exit ${result.code})`}; the change is saved. Fix the cause and apply it again, or undo the change.`;
        for (const rest of job.steps) if (rest.status === "pending") rest.status = "skipped";
        break;
      }
    }
    const failed = job.steps.find((step) => step.status === "failed");
    const check = checks.get(job.id);
    checks.delete(job.id);
    // The status is said only once the check is over: a poll must not read "done" of a change that is about to be put back.
    const status = failed ? "failed" : job.needsRebuild ? "needs-rebuild" : "done";
    if (!failed) {
      job.message = job.needsRebuild ? "Saved and applied as far as it goes: this change is part of the head's image, which an operator must rebuild (several minutes)." : job.steps.length === 0 ? "Saved. It takes effect the next time it is used." : "Applied.";
      if (job.services.includes(OWN_SERVICE)) job.message += ` The Settings service itself reads this at start: an operator restarts it.`;
    }
    if (check) await verify(job, check, failed);
    if (job.status === "running") job.status = status;
    job.finishedAt = now().toISOString();
    record();
  }

  /**
   * Queues a job for a restart class. Returns the job (status `queued`, or already `done` when there is nothing to run).
   * @param {{ restart: string, services?: string[], roles?: boolean, access?: boolean, pictures?: boolean, enable?: string[], disable?: string[], commit?: string|null, actor?: object, summary?: string, doctor?: boolean, desktopOn?: boolean,
   *   after?: (result: { applied: boolean }) => Promise<null | { code: string, reason: string, reverted: boolean }>, batch?: boolean }} request `batch`: a member's own change,
   *   applied together with the others of the kind that wait (never one with a check, which puts its own change back)
   */
  function enqueue({ restart, services = [], roles = false, access = false, pictures = false, enable = [], disable = [], commit = null, actor = null, summary = "", doctor = true, desktopOn = false, after, batch = false }) {
    const id = `${now().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
    const steps = stepsFor({ restart, services, roles, access, pictures, enable, disable, doctor });
    const job = {
      id,
      createdAt: now().toISOString(),
      commit,
      actor: actor ? { email: actor.email ?? null } : null,
      summary,
      restart,
      services,
      roles,
      access,
      pictures,
      enable,
      disable,
      doctor,
      // Desktops are being turned on: the page says their image is downloaded while this runs.
      ...(desktopOn ? { desktopOn } : {}),
      steps,
      needsRebuild: restart === "rebuild" && rebuild === "queue",
      status: "queued",
      message: "",
    };
    save(job);
    prune();
    if (after) checks.set(id, after);
    else if (batch && restart !== "rebuild") waiting.set(id, job);
    chain = chain.then(() => execute(job)).catch(() => {});
    return structuredClone(job);
  }

  return {
    enqueue,
    get: read,
    /** The newest jobs first. */
    list: (limit = 20) =>
      readdirSync(dir)
        .filter((n) => n.endsWith(".json"))
        .sort()
        .reverse()
        .slice(0, limit)
        .map((n) => JSON.parse(readFileSync(join(dir, n), "utf8"))),
    /** Resolves when every queued job has finished (tests, shutdown). */
    idle: () => chain,
  };
}
