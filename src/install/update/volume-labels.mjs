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

/** The shell the check runs: both volumes listed by type, mode, owner, size and checksum, and the two lists compared. */
const COMPARE = 'list() { cd "$1" && find . -mindepth 1 -exec stat -c "%n|%F|%a|%u:%g|%s" {} + | LC_ALL=C sort && find . -type f -exec sha256sum {} + | LC_ALL=C sort; }; list /a > /tmp/a && list /b > /tmp/b && cmp /tmp/a /tmp/b';

/** `docker run` arguments that compare the files of two volumes, both read-only: root with the capabilities that read every file, no network. Exits 0 when they hold the same. */
export const compareVolumesArgs = (a, b, image) => [
  "run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH",
  "--security-opt", "no-new-privileges:true", "-v", `${a}:/a:ro`, "-v", `${b}:/b:ro`, "--entrypoint", "sh", image, "-c", COMPARE,
];

const tail = (r) => (r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" | ");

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
      return { container, running: state === "running", project: project ?? "", service: service ?? "" };
    });
  };
  const same = async (a, b, image, what) => {
    const r = await docker(compareVolumesArgs(a, b, image));
    if (r.code !== 0) throw new VolumeLabelError(`${what} does not match what it was copied from (exit ${r.code}): ${tail(r)}`);
  };
  return { must, labelsOf, consumersOf, same, say };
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
    } else if (backupLabels === null) {
      throw new VolumeLabelError(`the update was putting the data of ${name} back, and its copy ${backup} is gone`);
    }
    const consumers = labels === null ? [] : await t.consumersOf(name);
    for (const c of consumers) {
      if (c.project !== project) throw new VolumeLabelError(`the volume ${name} is mounted by ${c.container}, which is not a container of the project ${project}: it is not stopped or removed here`);
      if (c.running && !restartable.includes(c.service)) throw new VolumeLabelError(`the volume ${name} is mounted by ${c.container}, a running container of ${c.service || "no service"}, which this update does not start again: stop it by hand, then run the update again`);
    }
    work.push({ key, name, backup, labels, entry, consumers });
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
    if (!phase || phase === "copying") {
      say(`${name} has no ${PROJECT_LABEL} label, so Settings could not start its services: it is made again with the labels, and its data copied to ${backup} first`);
      const running = w.consumers.filter((c) => c.running).map((c) => c.container);
      if (running.length) {
        say(`${running.join(", ")} stop${running.length === 1 ? "s" : ""}: nothing may write to ${name} while it is copied`);
        await t.must(["stop", "-t", String(timeoutSeconds), ...running], `stopping ${running.join(", ")}`);
      }
      save(name, { key, project, backup, phase: "copying" });
      try {
        if ((await t.labelsOf(backup)) !== null) await t.must(["volume", "rm", "-f", backup], `removing the half copy ${backup}`);
        await t.must(["volume", "create", "--label", `${BACKUP_LABEL}=${name}`, "--", backup], `creating the volume ${backup}`);
        await t.must(copyVolumeArgs(name, backup, image), `copying ${name} to ${backup}`);
        await t.same(name, backup, image, `the copy ${backup}`);
      } catch (err) {
        // The volume has not been touched: the half copy goes, and the update says why. Nothing is left to finish.
        await docker(["volume", "rm", "-f", backup]);
        save(name, null);
        throw err;
      }
      phase = "copied";
      save(name, { key, project, backup, phase });
      say(`${name} copied to ${backup} and compared with it`);
    }
    if (phase === "copied") {
      phase = "restoring";
      save(name, { key, project, backup, phase });
    }
    if (phase === "restoring") await restore(t, { docker, project, key, name, backup, image, say, removed });
    repaired.push(name);
    save(name, { key, project, backup, phase: "restored" });
    say(`${name} carries the labels of ${project} and holds what it held (${Math.round((Date.now() - started) / 1000)} s); ${backup} is kept until the update finishes`);
  }
  return { repaired, removed };
}

/** The last two phases: the volume made again with the labels and the copy put back in it. */
async function restore(t, { docker, project, key, name, backup, image, say, removed }) {
  const labels = await t.labelsOf(name);
  if (labels !== null && labels[PROJECT_LABEL] === undefined) {
    // The copy is whole (the journal says so and `copied` was only written after the comparison): the containers go, then the volume.
    const consumers = await t.consumersOf(name);
    for (const c of consumers) {
      if (c.project !== project) throw new VolumeLabelError(`the volume ${name} is mounted by ${c.container}, which is not a container of the project ${project}`);
    }
    const running = consumers.filter((c) => c.running).map((c) => c.container);
    if (running.length) await t.must(["stop", "-t", "120", ...running], `stopping ${running.join(", ")}`);
    if (consumers.length) {
      say(`${consumers.map((c) => c.container).join(", ")} removed (compose makes ${consumers.length === 1 ? "it" : "them"} again from the same configuration, on the new volume)`);
      await t.must(["rm", "-f", ...consumers.map((c) => c.container)], `removing ${consumers.map((c) => c.container).join(", ")}`);
      removed.push(...consumers.map((c) => c.container));
    }
    await t.must(["volume", "rm", name], `removing the volume ${name}`);
  } else if (labels !== null && labels[PROJECT_LABEL] !== project) {
    throw new VolumeLabelError(`the volume ${name} is labelled for the project ${labels[PROJECT_LABEL]}`);
  }
  if ((await t.labelsOf(name)) === null) await t.must(["volume", "create", ...labelFlags(projectLabels(project, key)), "--", name], `creating the volume ${name} with its labels`);
  await t.must(copyVolumeArgs(backup, name, image), `putting ${backup} back in ${name}`);
  await t.same(backup, name, image, `${name}`);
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
