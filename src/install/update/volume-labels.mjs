// The compose volumes an update finds without the labels compose puts on a volume it makes, and what it does about them. Pure but for the `docker` it is handed: no files but the journal.
//
// Compose labels every volume it creates with `com.docker.compose.project` and `com.docker.compose.volume`, and the Settings service's Docker guard (`docker-guard.mjs`, the settings
// policy) judges a verb on a volume by that label: a volume without it "was not made by this harness", so a `docker compose up` through Settings, which every change of the render class
// (a feature switch) ends in, is refused. A volume made by hand (the logins of OpenWA and Telegram, carried over to the install with `docker volume create` and a copy at the cutover of
// 2026-12-12) has no labels, and the engine cannot add a label to a volume that exists. So the update makes the volume again, under the same name, with the labels, and puts the data in it:
//
//   copying    the services using the volume stop; the volume's files are copied to `<volume>.unlabelled` (a volume of its own, labelled `com.vera.volume-backup`) and compared with the
//              source, file by file (type, mode, owner, size and checksum). A copy that cannot be made or does not match removes the half copy and stops the update: nothing else was touched.
//   copied     the copy is whole. The containers that mount the volume are removed (compose makes them again in `services`), then the volume itself.
//   restoring  the volume is made again with the project's labels and the copy is put back in it, then compared with the copy.
//   restored   the volume carries the labels and holds what it held. The copy stays until the update finishes (`dropBackups`), and a failure before that leaves it.
//
// Each phase is written to the journal before the step it names, and every step can be repeated, so an updater that dies anywhere (or an update that fails and is run again) finishes
// from where the engine and the journal say it was: the volume is only ever removed once the copy is whole, and nothing is put back from a copy that is not.
import { parse as parseYaml } from "yaml";
import { copyVolumeArgs } from "./data.mjs";

export const PROJECT_LABEL = "com.docker.compose.project";
export const VOLUME_LABEL = "com.docker.compose.volume";
/** Marks the copy an update keeps of a volume it makes again; the label's value is the volume. */
export const BACKUP_LABEL = "com.vera.volume-backup";
/** The name of the copy kept of a volume while it is made again. */
export const backupVolume = (volume) => `${volume}.unlabelled`;

/**
 * The project name and the volumes a compose file names, each with the name the engine gives it. A volume that is external is not the project's to label.
 * @param {string | null} text
 * @returns {{ project: string | null, volumes: { key: string, name: string }[] }}
 */
export function composeVolumes(text) {
  let file;
  try {
    file = text ? parseYaml(text) : null;
  } catch {
    return { project: null, volumes: [] };
  }
  const project = typeof file?.name === "string" && file.name ? file.name : null;
  if (!project) return { project: null, volumes: [] };
  const volumes = Object.entries(file.volumes ?? {})
    .filter(([, def]) => !def?.external)
    .map(([key, def]) => ({ key, name: typeof def?.name === "string" && def.name ? def.name : `${project}_${key}` }));
  return { project, volumes };
}

/** The labels compose gives the volume `key` of `project`. */
export const projectLabels = (project, key) => ({ [PROJECT_LABEL]: project, [VOLUME_LABEL]: key });
const labelFlags = (labels) => Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);

/** The exit status of a comparison that found a difference; any other non-zero status means the comparison itself failed. */
export const DIFFERENT = 3;
/**
 * The shell the check runs: both volumes listed by type, mode, owner, size, hard links and symlink target, and by checksum, and the two lists compared. Each list is written to a
 * file and its status looked at on its own: a pipe would hide a failing `find` behind the `sort` after it.
 */
const COMPARE = [
  'list() { cd "$1" || return 2; find . -mindepth 1 -exec stat -c "%n|%F|%a|%u:%g|%s|%h|%N" {} + > "/tmp/$2.s" || return 2; find . -type f -exec sha256sum {} + > "/tmp/$2.h" || return 2; LC_ALL=C sort "/tmp/$2.s" "/tmp/$2.h" > "/tmp/$2" || return 2; }',
  "list /a a || exit 2",
  "list /b b || exit 2",
  `cmp /tmp/a /tmp/b || exit ${DIFFERENT}`,
].join("; ");

/** `docker run` arguments that compare the files of two volumes, both read-only: root with the capabilities that read every file, no network. Exits 0 when they hold the same, 3 when they differ. */
export const compareVolumesArgs = (a, b, image) => [
  "run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH",
  "--security-opt", "no-new-privileges:true", "-v", `${a}:/a:ro`, "-v", `${b}:/b:ro`, "--entrypoint", "sh", image, "-c", COMPARE,
];

/** `docker run` arguments that read how much a volume holds and how much room is left where the engine keeps it: `du -sk` of the volume, then `df -Pk` of it. */
export const spaceArgs = (volume, image) => [
  "run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH",
  "--security-opt", "no-new-privileges:true", "-v", `${volume}:/v:ro`, "--entrypoint", "sh", image, "-c", "du -sk /v && df -Pk /v",
];

/** What `spaceArgs` printed, as `{ usedKb, availKb }`, or null when it is not that. */
export function parseSpace(text) {
  const lines = String(text).split("\n").map((l) => l.trim()).filter(Boolean);
  const used = Number(lines[0]?.split(/\s+/)[0]);
  const avail = Number(lines.at(-1)?.split(/\s+/)[3]);
  return Number.isFinite(used) && Number.isFinite(avail) && lines.length >= 3 ? { usedKb: used, availKb: avail } : null;
}

const tail = (r) => (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" | ");
/** A container that may be writing to a volume: anything but one that was never started or has stopped (a paused or restarting one counts). */
const writing = (state) => !["created", "exited", "dead"].includes(state);

/**
 * The journal: what an update has done to the volumes it made again, by volume. `read` gives `{ volumes: { [name]: { key, backup, phase } } }`, `write` stores it whole.
 * @typedef {{ read: () => { volumes: Record<string, { key: string, project: string, backup: string, phase: "copying" | "copied" | "restoring" | "restored" }> }, write: (value: object) => void }} Journal
 * @typedef {(args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} Docker
 */

export class VolumeLabelError extends Error {}

function tools(docker, say) {
  const must = async (args, what) => {
    const r = await docker(args);
    if (r.code !== 0) throw new VolumeLabelError(`${what} failed (exit ${r.code}): ${tail(r)}`);
    return r;
  };
  /** The labels of a volume (`{}` when it has none), or `null` when there is no such volume. */
  const labelsOf = async (name) => {
    const r = await docker(["volume", "inspect", "--format", "{{json .Labels}}", name]);
    if (r.code !== 0) {
      if (/no such volume/i.test(`${r.stderr}${r.stdout}`)) return null;
      throw new VolumeLabelError(`reading the volume ${name} failed (exit ${r.code}): ${tail(r)}`);
    }
    const text = r.stdout.trim();
    try {
      return (text && text !== "null" ? JSON.parse(text) : null) ?? {};
    } catch {
      throw new VolumeLabelError(`the labels of the volume ${name} are not readable: ${text.slice(0, 80)}`);
    }
  };
  /** Every container, running or not, that mounts the volume. */
  const consumersOf = async (name) => {
    const r = await must(["ps", "-a", "--filter", `volume=${name}`, "--format", `{{.Names}}\t{{.State}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "com.docker.compose.service"}}`], `listing the containers that mount ${name}`);
    return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const [container, state, project, service] = l.split("\t");
      return { container, running: writing(state), project: project ?? "", service: service ?? "" };
    });
  };
  /** Whether the two volumes hold the same files. A comparison that could not be made is an error, never a "no". */
  const same = async (a, b, image) => {
    const r = await docker(compareVolumesArgs(a, b, image));
    if (r.code === 0) return true;
    if (r.code === DIFFERENT) return false;
    throw new VolumeLabelError(`comparing ${a} with ${b} failed (exit ${r.code}): ${tail(r)}`);
  };
  const mustBeSame = async (a, b, image, what) => {
    if (!(await same(a, b, image))) throw new VolumeLabelError(`${what} does not match what it was copied from`);
  };
  const stop = async (consumers, seconds) => {
    const running = consumers.filter((c) => c.running).map((c) => c.container);
    if (running.length) await must(["stop", "-t", String(seconds), ...running], `stopping ${running.join(", ")}`);
    return running;
  };
  return { must, labelsOf, consumersOf, same, mustBeSame, stop, say };
}

/**
 * Makes the volumes of `volumes` that exist without the project's label again with it, data intact. Returns what it did; a volume that has the label, or does not exist (compose
 * makes it with the labels), is left alone.
 * @param {{ docker: Docker, project: string, volumes: { key: string, name: string }[], image: string, restartable: string[], journal: Journal, say?: (line: string) => void, timeoutSeconds?: number }} args
 *   `restartable`: the compose services the update starts again afterwards. A container that mounts a volume and is not one of them is not removed while it runs.
 * @returns {Promise<{ repaired: string[], removed: string[] }>} the volumes made again, and the containers removed for it (compose makes them again)
 */
export async function labelVolumes({ docker, project, volumes, image, restartable, journal, say = () => {}, timeoutSeconds = 120 }) {
  const t = tools(docker, say);
  const record = journal.read();
  /** @type {{ key: string, name: string, backup: string, labels: Record<string, string> | null, entry?: { key: string, backup: string, phase: string }, consumers: Awaited<ReturnType<typeof t.consumersOf>> }[]} */
  const work = [];

  // Everything that can be refused is refused before anything is changed.
  for (const { key, name } of volumes) {
    const labels = await t.labelsOf(name);
    const entry = record.volumes[name];
    if (labels && labels[PROJECT_LABEL] !== undefined && labels[PROJECT_LABEL] !== project) throw new VolumeLabelError(`the volume ${name} is labelled for the project ${labels[PROJECT_LABEL]}, not ${project}: it is not this installation's to make again`);
    const labelled = labels?.[PROJECT_LABEL] === project;
    if (!entry && (labels === null || labelled)) continue;
    if (entry?.phase === "restored") {
      if (labelled) continue;
      throw new VolumeLabelError(`the volume ${name} was made again with the project's labels and has none now (its copy is ${entry.backup}): look at it before anything is run again`);
    }
    const backup = backupVolume(name);
    const backupLabels = await t.labelsOf(backup);
    if (!entry) {
      if (backupLabels !== null) throw new VolumeLabelError(`the volume ${backup} exists and this update did not make it: remove it or rename it, then run the update again (it is where a copy of ${name} is kept while ${name} is made again)`);
    } else if (entry.phase === "copying" || entry.phase === "copied") {
      if (labelled) throw new VolumeLabelError(`the volume ${name} carries the project's labels but the update that was making it again had not put its data back (the copy is ${backup}): look at ${backup} before anything is run again`);
      if (labels === null) throw new VolumeLabelError(`the volume ${name} is gone and the update had not made it again (its data is in ${backup})`);
    }
    if (entry && entry.phase !== "copying" && backupLabels === null) throw new VolumeLabelError(`the update was making ${name} again and its copy ${backup} is gone: ${name} is not touched`);
    const consumers = labels === null ? [] : await t.consumersOf(name);
    for (const c of consumers) {
      if (c.project !== project) throw new VolumeLabelError(`the volume ${name} is mounted by ${c.container}, which is not a container of the project ${project}: it is not stopped or removed here`);
      if (c.running && !restartable.includes(c.service)) throw new VolumeLabelError(`the volume ${name} is mounted by ${c.container}, a running container of ${c.service || "no service"}, which this update does not start again: stop it by hand, then run the update again`);
    }
    work.push({ key, name, backup, labels, entry, consumers });
  }

  // The room the copies need, looked at before anything is stopped: every volume still to be copied is kept whole beside its original until the update stays.
  const fresh = work.filter((w) => !w.entry || w.entry.phase === "copying");
  if (fresh.length) {
    let needKb = 0;
    let availKb = Infinity;
    for (const w of fresh) {
      const r = await docker(spaceArgs(w.name, image));
      const space = r.code === 0 ? parseSpace(r.stdout) : null;
      if (!space) throw new VolumeLabelError(`reading how much ${w.name} holds and how much room is left failed (exit ${r.code}): ${tail(r)}`);
      needKb += space.usedKb;
      availKb = Math.min(availKb, space.availKb);
    }
    const mb = (kb) => Math.round(kb / 1024);
    if (availKb < needKb * 1.1) throw new VolumeLabelError(`there is not enough room to copy ${fresh.map((w) => w.name).join(" and ")} (${mb(needKb)} MB to hold again, ${mb(availKb)} MB free where the engine keeps its volumes): nothing was stopped or changed`);
  }

  const repaired = [];
  const removed = [];
  const save = (name, value) => {
    const next = journal.read();
    if (value) next.volumes[name] = value;
    else delete next.volumes[name];
    journal.write(next);
  };

  for (const w of work) {
    const { key, name, backup } = w;
    let phase = w.entry?.phase;
    const started = Date.now();
    /** The original is copied, with nothing writing to it, and the copy compared with it. Only ever done while the original is untouched. */
    const copy = async (consumers) => {
      say(`${name} has no ${PROJECT_LABEL} label, so Settings could not start its services: it is made again with the labels, and its data copied to ${backup} first`);
      const stopped = await t.stop(consumers, timeoutSeconds);
      if (stopped.length) say(`${stopped.join(", ")} stop${stopped.length === 1 ? "s" : ""}: nothing may write to ${name} while it is copied`);
      save(name, { key, project, backup, phase: "copying" });
      try {
        if ((await t.labelsOf(backup)) !== null) await t.must(["volume", "rm", "-f", backup], `removing the half copy ${backup}`);
        await t.must(["volume", "create", "--label", `${BACKUP_LABEL}=${name}`, "--", backup], `creating the volume ${backup}`);
        await t.must(copyVolumeArgs(name, backup, image), `copying ${name} to ${backup}`);
        await t.mustBeSame(name, backup, image, `the copy ${backup}`);
      } catch (err) {
        // The volume has not been touched: the half copy goes, and the update says why. Nothing is left to finish.
        await docker(["volume", "rm", "-f", backup]);
        save(name, null);
        throw err;
      }
      save(name, { key, project, backup, phase: "copied" });
      say(`${name} copied to ${backup} and compared with it`);
    };
    // True when the copy was made and compared by this run, with nothing started since: the comparison is not made again before the original goes.
    let compared = false;
    if (!phase || phase === "copying") {
      await copy(w.consumers);
      phase = "copied";
      compared = true;
    }
    if (phase === "copied") {
      phase = "restoring";
      save(name, { key, project, backup, phase });
    }
    if (phase === "restoring") {
      const outcome = await restore(t, { docker, project, key, name, backup, image, say, removed, compared });
      if (outcome === "stale") {
        // The original is unlabelled, so this update never touched it, and it no longer matches the copy of an earlier run: something wrote to it since (the services were started
        // again after that run stopped). The original is the newer, and it is kept as it is: the old copy goes and a new one is made from it.
        say(`${name} changed after its copy ${backup} was made (the services ran on it again): the copy is made again from the volume as it is`);
        await copy(await t.consumersOf(name));
        save(name, { key, project, backup, phase: "restoring" });
        if ((await restore(t, { docker, project, key, name, backup, image, say, removed, compared: true })) === "stale") throw new VolumeLabelError(`${name} changed while it was copied again: nothing was removed`);
      }
    }
    repaired.push(name);
    save(name, { key, project, backup, phase: "restored" });
    say(`${name} carries the labels of ${project} and holds what it held (${Math.round((Date.now() - started) / 1000)} s); ${backup} is kept until the update finishes`);
  }
  return { repaired, removed };
}

/**
 * The last two phases: the volume made again with the labels and the copy put back in it. Whatever mounts the volume is stopped first, and the copy has to exist: a volume mounted
 * `:ro` that is not there is made empty by the engine, and an empty copy put back would empty the volume. While the original is still there (unlabelled) it is compared with the copy
 * before it is removed, and a difference is "stale": the original was written to after the copy was made, so the copy is not what is to be kept.
 * @returns {Promise<"done" | "stale">}
 */
async function restore(t, { docker, project, key, name, backup, image, say, removed, compared = false }) {
  if ((await t.labelsOf(backup)) === null) throw new VolumeLabelError(`the copy ${backup} of ${name} is gone: ${name} is not touched`);
  const labels = await t.labelsOf(name);
  if (labels !== null && labels[PROJECT_LABEL] === undefined) {
    const consumers = await t.consumersOf(name);
    for (const c of consumers) {
      if (c.project !== project) throw new VolumeLabelError(`the volume ${name} is mounted by ${c.container}, which is not a container of the project ${project}`);
    }
    await t.stop(consumers, 120);
    if (!compared && !(await t.same(name, backup, image))) return "stale";
    if (consumers.length) {
      say(`${consumers.map((c) => c.container).join(", ")} removed (compose makes ${consumers.length === 1 ? "it" : "them"} again from the same configuration, on the new volume)`);
      await t.must(["rm", "-f", ...consumers.map((c) => c.container)], `removing ${consumers.map((c) => c.container).join(", ")}`);
      removed.push(...consumers.map((c) => c.container));
    }
    await t.must(["volume", "rm", name], `removing the volume ${name}`);
  } else if (labels !== null && labels[PROJECT_LABEL] !== project) {
    throw new VolumeLabelError(`the volume ${name} is labelled for the project ${labels[PROJECT_LABEL]}`);
  } else if (labels !== null) {
    // Already made again, and the copy back was not finished: whatever started on it meanwhile is stopped before the copy replaces what is there.
    const stopped = await t.stop(await t.consumersOf(name), 120);
    if (stopped.length) say(`${stopped.join(", ")} stopped: the copy of ${name} is put back over what is in it`);
  }
  if ((await t.labelsOf(name)) === null) await t.must(["volume", "create", ...labelFlags(projectLabels(project, key)), "--", name], `creating the volume ${name} with its labels`);
  await t.must(copyVolumeArgs(backup, name, image), `putting ${backup} back in ${name}`);
  await t.mustBeSame(backup, name, image, `${name}`);
  return "done";
}

/**
 * Finishes what an update left half done in the volumes it makes again, when it stopped while the data was being put back: the copy is put back and compared again. Nothing to do for a
 * journal with no such volume. Called when an update is undone, before the services it started from the previous release are made again, so none starts on a volume that is not whole.
 * @param {{ docker: Docker, image: string, journal: Journal, say?: (line: string) => void }} args
 */
export async function finishInterrupted({ docker, image, journal, say = () => {} }) {
  const t = tools(docker, say);
  const record = journal.read();
  const removed = [];
  for (const [name, entry] of Object.entries(record.volumes)) {
    if (entry.phase !== "restoring") continue;
    const labels = await t.labelsOf(name);
    // The original is still there, unlabelled: it was never touched, the release put back starts on it, and the next update decides again.
    if (labels !== null && labels[PROJECT_LABEL] === undefined) continue;
    say(`${name}: the update stopped while its data was put back; finishing that first`);
    await restore(t, { docker, project: entry.project, key: entry.key, name, backup: entry.backup, image, say, removed });
    const next = journal.read();
    next.volumes[name] = { ...entry, phase: "restored" };
    journal.write(next);
  }
  return { removed };
}

/** Removes the copies of the volumes that were made again and are whole, once the update that made them has stayed. */
export async function dropBackups({ docker, journal, say = () => {} }) {
  const record = journal.read();
  for (const [name, entry] of Object.entries(record.volumes)) {
    if (entry.phase !== "restored") continue;
    const r = await docker(["volume", "rm", "-f", entry.backup]);
    if (r.code !== 0) {
      say(`the copy ${entry.backup} of ${name} could not be removed (${tail(r)}); it is left for the next update`);
      continue;
    }
    delete record.volumes[name];
  }
  journal.write(record);
}
