// The owner's backup, from the Settings area. The same code `veractl backup` runs (`src/install/backup`), started from the service the
// head already talks to, for the one person whose copy it is: a backup holds every credential and the vault key, so it is the installation's
// owner's alone (`access.owner`), never an administrator's.
//
// What this adds to the command: a place the copies go (a directory the owner names, any directory of the machine, written through a container that
// mounts it when the service cannot write it itself), a key the product holds so a copy can be made with nobody there, a schedule, and how many
// copies to keep. The key is made once, shown once, and is not in any copy; a copy is never written into the directory that holds the key.
//
// A backup runs in the background (the answer to "back up now" is `202` and a job the page follows); one at a time.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownerEmail, normalizeEmail } from "../../tenant/capabilities.mjs";
import { createDocker } from "../../install/backup/docker.mjs";
import { installContext } from "../../install/backup/context.mjs";
import { keyFingerprint, parseKeyText } from "../../install/backup/format.mjs";
import { archiveName, isCopyOf } from "../../install/backup/manifest.mjs";
import { writeBackup } from "../../install/backup/run.mjs";
import { backupDirectory, badDestination } from "../../install/backup/sink.mjs";
import { filesInBucket, s3Access } from "../../install/backup/s3.mjs";
import { installPlan } from "../../install/backup/sources.mjs";
import { holdBackupLock, rekeyRunning, updateRunning } from "../../install/update/state.mjs";
import { checkSchedule, delayUntilNext } from "../../install/schedule.mjs";
import { ChangeError } from "./changes.mjs";

const DEFAULT_SCHEDULE = { every: "off", at: "03:30", weekday: 0, keep: 7 };
const EVERY = ["off", "day", "week"];
const MAX_COPIES_LISTED = 50;
const TIMER_LIMIT_MS = 2 ** 31 - 1;

const fail = (message, code, status) => new ChangeError(message, { code, status });

/**
 * @param {{
 *   stateDir: string,
 *   audit: ReturnType<import("./audit.mjs").openAudit>,
 *   tenantNow: () => Promise<object|null>,
 *   docker?: ReturnType<import("../../install/backup/docker.mjs").createDocker>,
 *   now?: () => Date,
 *   log?: (line: object) => void,
 * }} options `stateDir` is the installation's rendered state directory (`compose.env` is read from it); the records of this module are under `<stateDir>/settings`.
 */
/** The steps a copy goes through, as ids the page words in the person's language (never a step name of the writer). */
export const BACKUP_PHASES = Object.freeze(["starting", "database", "files", "closing", "pruning"]);

/** `starting`, `closing` and `pruning` pass through; a writer step is `<kind>:<key>`: a database (the head's, Hindsight's) or else files. */
export function phaseId(step) {
  if (BACKUP_PHASES.includes(step)) return step;
  return /^(mongo|postgres):/.test(String(step)) ? "database" : "files";
}

export function createBackups({ stateDir, audit, tenantNow, docker = createDocker(), now = () => new Date(), log = () => {} }) {
  const recordFile = join(stateDir, "settings", "backups.json");
  let timer = null;
  let current = null;

  const supportedWhy = () => (existsSync(join(stateDir, "compose.env")) ? null : "This installation is not one made by the installer (it has no compose.env), so there is nothing here to copy the way the installer lays it out. `veractl backup` on the machine does the same job.");
  const context = () => installContext({ stateDir });

  function readRecord() {
    try {
      const data = JSON.parse(readFileSync(recordFile, "utf8"));
      return data !== null && typeof data === "object" ? data : {};
    } catch {
      return {};
    }
  }
  function writeRecord(record) {
    mkdirSync(dirname(recordFile), { recursive: true, mode: 0o700 });
    const tmp = `${recordFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, recordFile);
  }
  const scheduleOf = (record) => ({ ...DEFAULT_SCHEDULE, ...(record.schedule ?? {}) });

  const keyFileOf = (ctx) => join(ctx.configHome, "backup", `${ctx.tenantId}.key`);
  function readKey(ctx) {
    try {
      return parseKeyText(readFileSync(keyFileOf(ctx), "utf8"));
    } catch {
      return null;
    }
  }
  function makeKey(ctx) {
    const file = keyFileOf(ctx);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    chmodSync(dirname(file), 0o700);
    const key = randomBytes(32);
    writeFileSync(file, `${key.toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(file, 0o600);
    return key;
  }

  const defaultDir = (ctx) => join(ctx.home, "backups");
  const dirOf = (ctx, record) => record.dir ?? defaultDir(ctx);
  const keepOut = (ctx) => [join(ctx.configHome, "backup"), ctx.configHome, ctx.clientsDir, ctx.credentialRoot];
  const directoryFor = (ctx, dir) => backupDirectory({ dir, docker, image: ctx.helperImage, directUnder: [ctx.home], s3: s3Access({ tenant: ctx.tenant, clientsDir: ctx.clientsDir }) });

  /** Only the installation's owner; the refusal is audited and says nothing a stranger could use. */
  async function ownerOnly(caller, action) {
    const tenant = await tenantNow();
    if (!tenant || !caller?.email || ownerEmail(tenant) !== normalizeEmail(caller.email)) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "not the owner" } });
      throw fail("only the installation's owner may back it up", "forbidden", 403);
    }
    return tenant;
  }

  async function state(caller) {
    await ownerOnly(caller, "backup.read");
    const why = supportedWhy();
    const base = { ok: true, supported: why === null, reason: why };
    if (why) return { ...base, dir: "", defaultDir: "", key: { present: false, fingerprint: null }, schedule: DEFAULT_SCHEDULE, running: null, last: null, copies: [] };
    const ctx = context();
    const record = readRecord();
    const key = readKey(ctx);
    let copies = [];
    try {
      copies = (await copiesOf(ctx, directoryFor(ctx, dirOf(ctx, record)))).slice(0, MAX_COPIES_LISTED);
    } catch (err) {
      log({ level: "warn", msg: "the backup directory could not be listed", error: String(err.message).slice(0, 200) });
    }
    return {
      ...base,
      dir: dirOf(ctx, record),
      defaultDir: defaultDir(ctx),
      key: { present: key !== null, fingerprint: key ? keyFingerprint(key) : null },
      schedule: scheduleOf(record),
      running: current ? { id: current.id, startedAt: current.startedAt, phase: current.phase } : null,
      last: record.last ?? null,
      copies,
    };
  }

  async function run(caller, { scheduled = false } = {}) {
    if (!scheduled) await ownerOnly(caller, "backup.run");
    const why = supportedWhy();
    if (why) throw fail(why, "unsupported", 409);
    if (current) throw fail("a backup is already running", "busy", 409);
    const ctx = context();
    const record = readRecord();
    const dir = dirOf(ctx, record);
    const problem = badDestination(dir, { keepOut: keepOut(ctx) });
    if (problem) throw fail(problem, "invalid", 400);
    const directory = directoryFor(ctx, dir);
    const unwritable = await directory.probe();
    if (unwritable) throw fail(unwritable, "invalid", 400);
    let key = readKey(ctx);
    let newKey = null;
    if (!key) {
      key = makeKey(ctx);
      newKey = key.toString("hex");
    }
    const id = randomBytes(8).toString("hex");
    // The lock first, then the look at the updater: an update that starts at the same moment sees the lock, and each refuses the other.
    const releaseLock = holdBackupLock(ctx.stateDir);
    if (updateRunning(ctx.stateDir)) {
      releaseLock();
      throw fail("an update is running: a backup would read the volumes it is changing. Try again when it has finished", "busy", 409);
    }
    if (rekeyRunning(ctx.stateDir)) {
      releaseLock();
      throw fail("the vault's keys are being changed: try again when that has finished", "busy", 409);
    }
    current = { id, startedAt: now().toISOString(), phase: "starting", releaseLock };
    audit.record({ actor: caller ?? null, action: scheduled ? "backup.scheduled" : "backup.run", target: id, outcome: "ok", detail: { dir, phase: "started" } });
    execute({ ctx, directory, dir, key, caller, scheduled }).catch((err) => log({ level: "error", msg: "backup job", error: String(err?.message ?? err).slice(0, 300) }));
    return { ok: true, id, newKey };
  }

  async function execute({ ctx, directory, dir, key, caller, scheduled }) {
    const job = current;
    const name = archiveName(ctx.tenantId, now());
    let outcome = { id: job.id, startedAt: job.startedAt, finishedAt: null, ok: false, name: null, bytes: null, error: null };
    let sink = null;
    try {
      // This service has the administrator's home and the services' home (read-only) mounted, and a Docker guard that starts no container mounting any other host path.
      const steps = await installPlan(ctx, { docker, visible: [ctx.home, ctx.svcHome] });
      sink = directory.open(name);
      const written = await writeBackup({
        about: { tenantId: ctx.tenantId, storage: filesInBucket(ctx.tenant) },
        steps,
        sink: sink.stream,
        secret: { key },
        phase: (p) => { job.phase = phaseId(p); },
        log: (line) => log({ level: "info", msg: "backup", line }),
      });
      const { bytes } = await sink.finish();
      sink = null;
      outcome = { ...outcome, ok: true, name, bytes };
      // What a step said while it ran that the copy is not a snapshot of (files of a running service that changed as they were read): the copy is whole and restorable, the owner is told.
      if (written.warnings.length) outcome.warnings = written.warnings.slice(0, 10).map((w) => `${w.entry}: ${w.text}`);
      job.phase = "pruning";
      await prune(ctx, directory, scheduleOf(readRecord()).keep);
    } catch (err) {
      await sink?.abort();
      outcome.error = String(err?.message ?? err).replace(/\s+/g, " ").slice(0, 300);
    } finally {
      outcome.finishedAt = now().toISOString();
      writeRecord({ ...readRecord(), last: outcome });
      audit.record({ actor: caller ?? null, action: scheduled ? "backup.scheduled" : "backup.run", target: job.id, outcome: outcome.ok ? "ok" : "failed", detail: { name: outcome.name, bytes: outcome.bytes, warnings: outcome.warnings?.length ?? 0 } });
      job.releaseLock();
      current = null;
      arm();
    }
  }

  /** This installation's copies in `directory`, newest first: another installation's in the same place are not listed and never pruned. */
  const copiesOf = async (ctx, directory) => (await directory.list()).filter((c) => isCopyOf(c.name, ctx.tenantId));

  /** The newest `keep` copies stay; older ones of this installation go. */
  async function prune(ctx, directory, keep) {
    const copies = await copiesOf(ctx, directory);
    await directory.remove(copies.slice(keep).map((c) => c.name));
  }

  async function settings(caller, body) {
    await ownerOnly(caller, "backup.settings");
    const why = supportedWhy();
    if (why) throw fail(why, "unsupported", 409);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw fail("the body is not an object", "invalid", 400);
    const ctx = context();
    const record = readRecord();
    const next = { ...record };
    if (Object.hasOwn(body, "schedule")) {
      const given = body.schedule;
      if (given === null || typeof given !== "object" || Array.isArray(given)) throw fail("the schedule is not an object", "invalid", 400);
      const merged = { ...scheduleOf(record), ...given };
      if (!EVERY.includes(merged.every)) throw fail('a schedule is "off", "day" or "week"', "invalid", 400);
      if (!Number.isInteger(merged.keep) || merged.keep < 1 || merged.keep > 60) throw fail("keep between 1 and 60 copies", "invalid", 400);
      try {
        checkSchedule({ at: merged.at, weekday: merged.weekday });
      } catch (err) {
        throw fail(err.message.replace(/^schedule: /, ""), "invalid", 400);
      }
      if (merged.every !== "off" && readKey(ctx) === null) throw fail('Run "Back up now" once first: it makes the backup key, and shows it to you once.', "invalid", 400);
      next.schedule = { every: merged.every, at: merged.at, weekday: merged.weekday, keep: merged.keep };
    }
    if (Object.hasOwn(body, "dir")) {
      if (body.dir === null || body.dir === "") delete next.dir;
      else {
        if (typeof body.dir !== "string") throw fail("the directory is not text", "invalid", 400);
        const dir = body.dir.trim();
        const problem = badDestination(dir, { keepOut: keepOut(ctx) });
        if (problem) throw fail(problem, "invalid", 400);
        // A directory this service cannot write itself is written through a container the settings guard starts, and the guard allows only the directory this record names:
        // the record names it before it is tried, and is put back when it cannot be written.
        writeRecord({ ...record, dir });
        let unwritable;
        try {
          unwritable = await directoryFor(ctx, dir).probe();
        } finally {
          if (unwritable !== null) writeRecord(record);
        }
        if (unwritable) throw fail(unwritable, "invalid", 400);
        next.dir = dir;
      }
    }
    writeRecord(next);
    audit.record({ actor: caller, action: "backup.settings", outcome: "ok", detail: { dirChanged: Object.hasOwn(body, "dir"), schedule: next.schedule?.every ?? "off" } });
    arm();
    return state(caller);
  }

  async function keyOf(caller) {
    await ownerOnly(caller, "backup.key");
    const why = supportedWhy();
    if (why) throw fail(why, "unsupported", 409);
    const key = readKey(context());
    if (!key) throw fail("there is no backup key yet: run a backup first", "not_found", 404);
    audit.record({ actor: caller, action: "backup.key", outcome: "ok", detail: {} });
    return { ok: true, key: key.toString("hex"), fingerprint: keyFingerprint(key) };
  }

  /** The next scheduled run, from the schedule on file; one timer, re-armed after every change and every run. */
  function arm() {
    clearTimeout(timer);
    timer = null;
    if (supportedWhy()) return;
    const schedule = scheduleOf(readRecord());
    if (schedule.every === "off") return;
    const wait = delayUntilNext(schedule.every === "week" ? { at: schedule.at, weekday: schedule.weekday } : { at: schedule.at }, { now: now(), firstRun: false });
    timer = setTimeout(async () => {
      timer = null;
      try {
        await run(null, { scheduled: true });
      } catch (err) {
        // A scheduled copy that cannot start (a full disk's directory, a busy one) is the next one's to retry; the reason is in the service log and the audit.
        log({ level: "warn", msg: "a scheduled backup did not start", error: String(err?.message ?? err).slice(0, 200) });
        writeRecord({ ...readRecord(), last: { id: "scheduled", startedAt: now().toISOString(), finishedAt: now().toISOString(), ok: false, name: null, bytes: null, error: String(err?.message ?? err).slice(0, 300) } });
        arm();
      }
    }, Math.min(wait, TIMER_LIMIT_MS));
    timer.unref?.();
  }

  return {
    state,
    run: (caller) => run(caller),
    settings,
    key: keyOf,
    /** Starts the schedule on file. */
    start: arm,
    close() {
      clearTimeout(timer);
      timer = null;
    },
    /** For tests: waits for the running backup, if any. */
    async idle() {
      while (current) await new Promise((r) => setTimeout(r, 20));
    },
  };
}
