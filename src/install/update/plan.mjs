// The order an update does things in, and what undoes each of them. Pure: no Docker, no files. `run.mjs` does what this says, and the tests of this file
// are the tests of the order, because the order is what makes an update safe: the head that answers is never stopped until the next one has been proven.
//
//   resolve     the release is read and refused when it cannot be reached from here
//   pull        its images are pulled by digest (nothing is changed)
//   snapshot    what an update changes is copied aside, to go back to
//   files       the product's files, `install.env` and the head's image (built from the release's base, named in `image.next`) are put in place
//   migrate     the release's migrations that only add (`migrations.mjs`): the release that runs now keeps working on what they leave
//   render      everything the installation's files say is rendered again, with the release's own code
//   data        a service whose image migrates its own data when it starts (OpenWA, Hindsight: `data.mjs`) and that the release moves to another image is stopped and its volume
//               is copied aside, before the new image first starts; a rollback never gets here, it is refused earlier when it would cross such a move
//   volumes     a volume of the project that exists without the labels compose puts on one it makes (a login volume made by hand) is made again with them, its data copied through a
//               compared copy first (`volume-labels.mjs`): Settings' Docker guard refuses a compose command on a volume that does not carry them
//   services    every service that can be replaced without losing work is (a changed one is recreated, an unchanged one is left alone)
//   browsers    every browser profile whose container is not on the release's browser image is brought up on it and waited for until it answers: the sync of the
//               agents through the next head is the first thing that reads a browser's tools, and gives a browser about ten seconds
//   direct-swap only a rollback to a release that has no door: the door goes and the head is made again where it was (the head stops for a few seconds), and none of the six steps
//               between `candidate` and `drain-next` runs
//   candidate   the next head starts beside the running one, on its own port, and proves it answers; the agents are synced through it
//   switch      the door moves to the next head: new requests go there, a request in flight finishes where it is
//   check       `doctor`, on the whole installation as it is now
//   drain-old   the head that was running answers what it had been asked, then goes
//   replace-head   its container is made again from the release's image, then the services that name that image (`HEAD_IMAGE_SERVICES`)
//   switch-back the door moves to it
//   drain-next  the candidate answers what it had been asked, then goes
//   agents      the services a running coding agent lives in are replaced once no agent is working
//   finish      the record, the snapshot and what the release replaced
//
// Anything that fails up to and including `drain-next` puts the installation back to the release it came from (`recoveryOps`). A failure in `agents` does not: the head and
// the services already run the release, and what is left is one service the work in it keeps from being replaced yet.

import { parse as parseYaml } from "yaml";

/** The steps in order, each with the phase a person is told about (Settings words it; the ids are the contract). */
export const STEPS = Object.freeze([
  { id: "resolve", phase: "starting" },
  { id: "pull", phase: "pulling" },
  { id: "snapshot", phase: "preparing" },
  { id: "files", phase: "preparing" },
  { id: "migrate", phase: "preparing" },
  { id: "render", phase: "preparing" },
  { id: "data", phase: "preparing" },
  { id: "volumes", phase: "preparing" },
  { id: "services", phase: "services" },
  { id: "browsers", phase: "services" },
  { id: "direct-swap", phase: "head" },
  { id: "candidate", phase: "head" },
  { id: "switch", phase: "switching" },
  { id: "check", phase: "checking" },
  { id: "drain-old", phase: "draining" },
  { id: "replace-head", phase: "head" },
  { id: "switch-back", phase: "switching" },
  { id: "drain-next", phase: "draining" },
  { id: "agents", phase: "agents" },
  { id: "finish", phase: "done" },
]);

export const PHASES = Object.freeze(["starting", "pulling", "preparing", "services", "head", "checking", "switching", "draining", "agents", "done"]);
const ids = STEPS.map((s) => s.id);
export const phaseOf = (step) => STEPS.find((s) => s.id === step)?.phase ?? "starting";
export const indexOfStep = (step) => ids.indexOf(step);

/**
 * The steps an update runs. A fresh update runs them all; finishing one that stopped at `agents` runs the last two; a rollback does not migrate (the release it returns to
 * runs on what the newer one left, which only added; and it takes no copy of a service's data: one that would have to be restored is refused in `resolve`; nor does it make a volume
 * again: that is an update's). On a layout with no door yet (`direct`, an installation made before it existed) the door is put up in `switch`, and the
 * head that answered goes with it: the one moment of an update that is not seamless, and it happens once.
 * @param {{ kind: "update" | "rollback", resume?: boolean, direct?: boolean }} how - `direct`: the release a rollback goes back to has no door in front of its head
 */
export function stepsFor({ kind, resume = false, direct = false }) {
  if (resume) return ["agents", "finish"];
  const between = new Set(["candidate", "switch", "check", "drain-old", "replace-head", "switch-back", "drain-next"]);
  return ids.filter((id) => {
    if (kind === "rollback" && (id === "migrate" || id === "data" || id === "volumes")) return false;
    if (id === "direct-swap") return direct;
    if (direct && between.has(id) && id !== "check") return false;
    return true;
  });
}

/** The services an update never replaces itself or in the middle: the heads (their own steps), the door, and the services a running agent lives in (`AGENT_GROUP`). */
export const HEAD_SERVICES = Object.freeze(["api", "api-next"]);
export const DOOR_SERVICE = "head-switch";
/**
 * Dispatch runs each coding agent's supervisor inside its own container, `reap` joins that container's process namespace, and the agents guard is the daemon connection every
 * agent's standard input and output goes through: replacing one of them ends a run that is working. They are replaced when none is: with the other services when no run is working
 * as the update starts them (the usual case), else in the `agents` step once the last one ends. `agents-probe` goes with them, since its health is whether an agent's container
 * reaches dispatch: a new probe in front of the previous dispatch is unhealthy for no fault of either.
 */
export const AGENT_GROUP = Object.freeze(["dispatch", "reap", "docker-guard-agents", "agents-probe"]);

/** The services `up -d` is asked for in `services`: every one of the project except the two heads, the door and the agent group. */
export function replaceableServices(all) {
  const skip = new Set([...HEAD_SERVICES, DOOR_SERVICE, ...AGENT_GROUP]);
  return all.filter((name) => !skip.has(name)).sort();
}

/** The services of the agent group the installation has, in the order they are brought up (the guard first: dispatch waits for it). */
export const agentServices = (all) => ["docker-guard-agents", "dispatch", "reap", "agents-probe"].filter((name) => all.includes(name));

/**
 * The services besides the heads whose configuration names the head's image (`${LIBRECHAT_IMAGE}`): the Settings guard, which allows that image by name. `services` replaces them
 * while the head that was running is still the head, so they carry its image; once the next head is the head they are replaced again. Left behind, the next change made from
 * Settings asks compose to recreate the guard that change goes through, and the guard refuses (measured after the update to 0.1.0-rc.45).
 */
export const HEAD_IMAGE_SERVICES = Object.freeze(["docker-guard-settings"]);
export const headImageServices = (all) => HEAD_IMAGE_SERVICES.filter((name) => all.includes(name));

/**
 * What puts the installation back, in order, for a failure in `step`. Every operation can be repeated, and an operation that has nothing to do (a candidate that never started)
 * does nothing. The order is the point: the door goes back to the head that kept running before the candidate goes, and the files go back before anything is made again from them.
 *
 * - until `files` changes anything, nothing has to be undone but the pull;
 * - from `files` to `render` only files changed: they are put back;
 * - from `services` the services were replaced: they are replaced again from the files put back (rendered by the release being left), the data of a service whose image
 *   migrates it put back first from the copy `data` made (`restore-data`: it does nothing for a service whose new image never started, and replaces nothing but a copy that was
 *   completed). `restore-data` also finishes a volume `volumes` was putting back when it failed, so no service is made again on a volume that is not whole;
 * - from `browsers` the profiles that were brought up on the release's image are brought up again on the one the restored files name, once the previous release's services (the broker
 *   among them) run again, so that is the last thing done;
 * - from `candidate` the candidate is removed; from `switch` the door goes back first;
 * - from `drain-old` on, the head that was running may be gone (stopped to be replaced): it is made again from the files put back, and the door goes to it.
 *
 * On a layout with no door (`direct`) a failure from `switch` on finds the door built and the head that answered stopped to free its port: the door is taken down and the head is
 * made again where it was, which is the same gap the update made going the other way.
 *
 * `agents` and `finish` undo nothing: the release is in place.
 * @param {string} step
 * @param {{ layout?: "switch" | "direct" }} [options] - the layout the installation had before the update
 * @returns {string[]}
 */
export function recoveryOps(step, { layout = "switch" } = {}) {
  const at = indexOfStep(step);
  if (at < 0) throw new Error(`unknown step "${step}"`);
  if (at <= indexOfStep("snapshot")) return [];
  if (at >= indexOfStep("agents")) return [];
  // The head of a rollback without a door was stopped to be made again: there is no running head to go back to, and the files of the release it left are not what it was started from.
  if (step === "direct-swap") return [];
  if (at <= indexOfStep("render")) return ["restore-files"];
  const common = ["restore-files", "render-previous", "restore-data", "services-previous"];
  if (at <= indexOfStep("services")) return common;
  const browsersBack = ["browsers-previous"];
  if (at <= indexOfStep("candidate")) return ["discard-candidate", ...common, ...browsersBack];
  if (layout === "direct") return ["discard-candidate", "restore-files", "render-previous", "remove-door", "recreate-head", "restore-data", "services-previous", ...browsersBack];
  if (at <= indexOfStep("check")) return ["door-to-head", "discard-candidate", ...common, ...browsersBack];
  return ["restore-files", "render-previous", "recreate-head", "door-to-head", "discard-candidate", "restore-data", "services-previous", ...browsersBack];
}

/** Whether a failure in `step` is one the installation goes back from (`recoveryOps` is not empty, or the release was being put in place) rather than one it reports and keeps. */
export function failureKeepsRelease(step) {
  return indexOfStep(step) >= indexOfStep("agents");
}

/**
 * The verdict of `doctor` run up to `attempts` times with a pause between: a check that fails once while a service that was just replaced settles is not a failed update, a
 * check that fails every time is. @param {number[]} exitCodes - what each attempt returned, in order.
 */
export function checkVerdict(exitCodes, { attempts = 3 } = {}) {
  const taken = exitCodes.slice(0, attempts);
  if (taken.some((code) => code === 0)) return { pass: true, attempts: taken.length };
  return { pass: false, attempts: taken.length, retry: taken.length < attempts };
}

/**
 * The connections that hold a head up: the count of established ones on its port in `/proc/net/tcp` and `/proc/net/tcp6` (the updater shares the host's network namespace).
 * What the door's pooled idle connections held to that head is closed when the door is reloaded, so after the switch what is left is a request still being answered.
 * @param {string[]} tables - the text of the two files
 */
export function establishedOn(port, tables) {
  let n = 0;
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const local = cols[1];
      const local_port = parseInt(local.slice(local.lastIndexOf(":") + 1), 16);
      if (local_port === port && cols[3] === "01") n += 1;
    }
  }
  return n;
}

/**
 * Whether a head has been idle long enough to stop: `samples` are the counts read at intervals, newest last; it needs `quiet` of them in a row at zero.
 * @param {number[]} samples
 */
export const drained = (samples, { quiet = 3 } = {}) => samples.length >= quiet && samples.slice(-quiet).every((n) => n === 0);

/**
 * Which agent each voice of the picker opens, from the text of `librechat.yaml`: what the agent sync changes that a head has to start again to read. The render and the sync
 * write the modelSpecs block in two shapes (the sync's comments and quoting, the picker's `iconURL`, the order the voices synced in), so comparing the text restarted the next
 * head in every update, a second start before the door could move. Those differences open the same agents, and the head that runs once the update is done is started
 * from the render's block anyway. A file that does not parse never compares equal to one that does, so the next head starts again on it.
 * @param {string} text - the text of `librechat.yaml`
 * @returns {string} a key that is the same for two files whose voices open the same agents
 */
export function specAgents(text) {
  let list;
  try {
    list = parseYaml(text)?.modelSpecs?.list;
  } catch {
    return `unparsable:${text}`;
  }
  if (!Array.isArray(list)) return "";
  const pairs = list.map((spec) => [String(spec?.name ?? ""), String(spec?.preset?.agent_id ?? "")]);
  return JSON.stringify(pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
