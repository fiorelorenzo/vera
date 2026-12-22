// A restart of the head that the door never sees. LibreChat reads `librechat.yaml` once, when it starts, so a Settings apply that rewrote the agents block (the sync) or the
// head's config (a render) ends with the head started again, and `docker compose restart api` leaves 3080 answering 502 for as long as the head takes to listen (about 40 s, measured
// 2026-12-17: 83 of 308 probes at half a second). An update avoids that with the head beside the head (`src/install/update/run.mjs`): the next head starts on 3082, the door
// (`head-switch`, 3080) moves to it, the head that was running is replaced, the door moves back. This is the same sequence for a head whose image does not change, the Settings
// service's `veractl apply` and `veractl up` reaching it through `restartHead` (`up.mjs`). It uses the update's own pieces (`head-switch.mjs`), and the Settings guard's policy
// already allows what it asks the daemon for (`docker-guard.mjs`, `docker-guard-settings.test.mjs`: the next head's create, a start, a stop, an exec on the door and on the head).
//
//   1. `api-next` starts on the head's current image (`LIBRECHAT_IMAGE_NEXT`), recreated so it reads the file as it is now, and has to answer its page and its configuration;
//   2. the door moves to it, and every request from then on is its;
//   3. the head that was running ends its subscription streams (the tabs open them again, on the next head), waits for the answers still being written (bounded: the restart it
//      replaces cut them at once), and restarts, reading the file as it is now;
//   4. the door moves back, the next head ends its streams the same way, waits, and is removed.
//
// The same sequence carries a change of the head's environment, which `up -d` would otherwise put in place by making the container again with nobody answering (`up.mjs`,
// `upServices`): the next head starts on the new environment, and step 3 makes the head that was running again (`recreate`) where it would restart it.
//
// Nothing is rolled when it cannot be done safely: no door or no next head in this installation, an update in the middle of putting a release in place (`image.next`), or a door that
// does not answer for the head it names. The caller restarts the head in place then, as it always did. A roll that stopped after the door moved (the head that was running did not
// come back) leaves the door on the next head, which answers; the next apply finds it there and finishes the roll from step 3.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors.mjs";
import { parseEnvFile } from "../../install/install.mjs";
import { DOOR_RELOAD_ARGS, HEAD_CONTAINER, HEAD_PORT, NEXT_CONTAINER, NEXT_PORT, SWITCH_CONTAINER, doorForwardsTo, endStreamsArgs, readActive, writeSwitch } from "../../install/update/head-switch.mjs";
import { drained, establishedOn } from "../../install/update/plan.mjs";

const NEXT_SERVICE = "api-next";
const NEXT_PROFILE = "head-next";
/** How long a head may take to answer after it starts (the head took about 40 s on the owner's machine), and how long the head being left is given to finish what it is answering. */
export const START_MS = 120_000;
export const DRAIN_MS = 120_000;

const readOrNull = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const healthUrl = (port) => `http://127.0.0.1:${port}/health`;

/** The head's container made again from the project as it is now, whether or not compose sees a change. */
export const RECREATE_HEAD = ["up", "-d", "--no-deps", "--force-recreate", "api"];

/** `docker inspect` says the container is running. */
const running = (io, container) => {
  const r = io.run("docker", ["inspect", "-f", "{{.State.Running}}", container], { encoding: "utf8" });
  return r.status === 0 && String(r.stdout ?? "").trim() === "true";
};

/**
 * Whether the head can be rolled, and from where.
 * @param {{ composeFile: string, outDir: string }} args
 * @param {{ run: Function, fetch: Function, sleep: Function }} io
 * @returns {Promise<{ mode: "roll" | "resume", image: string } | { plain: string }>} `plain` says why the head is to be restarted in place
 */
export async function planRoll({ composeFile, outDir }, io) {
  const text = readOrNull(composeFile);
  if (text == null || !/^ {2}api-next:/m.test(text)) return { plain: "this installation has no next head" };
  if (existsSync(join(outDir, "image.next"))) return { plain: "an update is putting a release in place" };
  const image = parseEnvFile(readOrNull(join(outDir, "compose.env")) ?? "").LIBRECHAT_IMAGE;
  if (!image) return { plain: "the head's image is not recorded" };
  if (!running(io, SWITCH_CONTAINER)) return { plain: "the door is not running" };
  const active = readActive(outDir);
  const seen = await doorForwardsTo(active, io, 2);
  if (!seen.ok) return { plain: `the door does not answer for the head on ${active} (${seen.seen})` };
  if (active === HEAD_PORT) return { mode: "roll", image };
  return running(io, NEXT_CONTAINER) ? { mode: "resume", image } : { plain: `the door is on ${active} and there is no next head there` };
}

/**
 * Restarts the head's `api` container with the door in front of a head that answers the whole time. See the header for the order.
 *
 * @param {{ base: string[], outDir: string, image: string, mode: "roll" | "resume", recreate?: boolean, wait: (url: string, ms: number) => Promise<boolean>, log: (line: string) => void }} args `base` is the project's own
 *   `docker compose` arguments; `recreate` makes the head's container again instead of restarting it
 * @param {{ run: Function, fetch: Function, sleep: Function, now: () => number, procNet: () => string[] }} io
 */
export async function rollHead({ base, outDir, image, mode, recreate = false, wait, log }, io) {
  const docker = (args, options = {}) => io.run("docker", args, { stdio: "inherit", ...options });
  const compose = (args) => docker([...base, "--profile", NEXT_PROFILE, ...args], { env: { ...process.env, LIBRECHAT_IMAGE_NEXT: image } });
  const must = (result, what) => {
    if (result.status !== 0) throw new CliError(`${what} failed (exit ${result.status})`, { exitCode: 1 });
  };
  const removeNext = () => compose(["rm", "-sf", NEXT_SERVICE]);

  const answers = async (port, what) => {
    if (!(await wait(healthUrl(port), START_MS))) throw new CliError(`${what} did not answer on 127.0.0.1:${port} within ${START_MS / 1000} s`, { exitCode: 1 });
    for (const path of ["/", "/api/config"]) {
      const res = await io.fetch(`http://127.0.0.1:${port}${path}`);
      if (res.status !== 200) throw new CliError(`${what} answered ${res.status} to ${path}`, { exitCode: 1 });
    }
  };

  const moveDoor = async (port) => {
    log(`the door moves to the head on ${port}`);
    writeSwitch(outDir, port);
    const reload = io.run("docker", [...DOOR_RELOAD_ARGS], { stdio: "inherit" });
    must(reload, "reloading the door");
    const { ok, seen } = await doorForwardsTo(port, io);
    if (!ok) throw new CliError(`the door does not forward to the head on ${port} (${seen})`, { exitCode: 1 });
  };

  // The tabs' subscription streams never end by themselves, so a head that is left is asked to end them, then given the time an answer being written needs.
  const leave = async (container, port, what) => {
    const asked = io.run("docker", endStreamsArgs(container), { encoding: "utf8" });
    log(asked.status === 0 ? `${what}: its subscription streams were asked to end (the tabs open them again)` : `${what}: its subscription streams could not be ended (exit ${asked.status}); waiting for them`);
    const samples = [];
    const deadline = io.now() + DRAIN_MS;
    for (;;) {
      samples.push(establishedOn(port, io.procNet()));
      if (drained(samples)) return;
      if (io.now() >= deadline) return log(`${what}: ${samples.at(-1)} connection(s) are still open after ${DRAIN_MS / 1000} s; they close with the restart`);
      await io.sleep(2000);
    }
  };

  if (mode === "roll") {
    log(`starting the next head on ${NEXT_PORT} from the head's image, beside the one answering`);
    let moved = false;
    try {
      must(compose(["up", "-d", "--no-deps", "--force-recreate", NEXT_SERVICE]), "starting the next head");
      await answers(NEXT_PORT, "the next head");
      moved = true;
      await moveDoor(NEXT_PORT);
    } catch (err) {
      // Nothing was asked of the head that was answering: the door goes back to it if it may have moved, the next head goes, and the apply fails by itself.
      if (moved) {
        try {
          writeSwitch(outDir, HEAD_PORT);
          io.run("docker", [...DOOR_RELOAD_ARGS], { stdio: "inherit" });
        } catch {
          // the door still names the head that was answering, which is what matters
        }
      }
      removeNext();
      throw err;
    }
  } else {
    log(`the door is on the next head (${NEXT_PORT}), left there by a roll that stopped: finishing it`);
  }

  await leave(HEAD_CONTAINER, HEAD_PORT, "the head that was running");
  if (recreate) must(docker([...base, ...RECREATE_HEAD]), "docker compose up --force-recreate api");
  else must(docker([...base, "restart", "api"]), "docker compose restart api");
  try {
    await answers(HEAD_PORT, "the restarted head");
    await moveDoor(HEAD_PORT);
  } catch (err) {
    throw new CliError(`${err.message}; the door stays on the next head, which answers, and the next apply finishes the roll`, { exitCode: 1 });
  }
  await leave(NEXT_CONTAINER, NEXT_PORT, "the next head");
  must(removeNext(), "removing the next head");
}
