// `veractl apply --tenant <id> --class sync|pictures|render|doctor [--roles] [--skip-doctor] [--dry-run]`: what the Settings service asks the
// host to do after it committed a change, one command so the service never composes host steps itself.
//
//   --class sync     the change is to agents (a voice, its prompt, its tools, its picture): draw the avatars, `sync --write`, restart the head's api
//                    container so it reads the new modelSpecs (behind the door: `head-roll.mjs` keeps 3080 answering), wait for it. `veractl up` ends the same way.
//   --class pictures only a voice's still picture changed (it was given a face, or gave one up): draw the avatars and, when a PNG differs,
//                    `sync --write` them, with nothing restarted: the head serves each agent's current picture (`tenantFace.js`, `liveIcons`).
//   --class doctor   only the health check (what the service runs last, after the units a change added are installed)
//   --skip-doctor    with render: everything `up` does except its final doctor
//   --skip-sync      with render: stop once the head runs what was rendered (no sync, no doctor). The Settings service then restarts the
//                    services the change names and runs `--class sync`: a service that reads the tenant once at start (the browser broker,
//                    which a new browser's tools need) is restarted before the sync asks the head for those tools.
//   --class render   the change is to rendered files (env, units, the head's config, a credential): exactly
//                    `veractl up`, which renders, recreates the container, syncs, restarts the api and runs doctor.
//   --roles          also converge the head's roles and their members (`sync-roles --write`), which needs the head up.
//
// The restart classes `live`, `service` and `rebuild` need nothing here: `live` nothing, `service` restarts units, which the
// service does itself from an allowlist, and `rebuild` is a build (`deploy/overlay/build.mjs`) followed by `render`.
import { holdMaintenance } from "../../shared/maintenance.mjs";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors.mjs";
import { runSync } from "./sync.mjs";
import { avatarDigests, avatarsChanged, avatarsPending, clearAvatarsPending } from "./avatars.mjs";
import { defaultOutDir, runRender } from "./render.mjs";
import { AGENTS_FILE, recreateForNewAgents, restartHead, runSyncRoles, runUp } from "./up.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";
import { runDoctor, composeFileFor } from "./doctor.mjs";

/**
 * @param {{ repoRoot: string, tenant: string, class: "sync"|"pictures"|"render"|"doctor", roles?: boolean, compose?: string, dryRun?: boolean, skipDoctor?: boolean, skipSync?: boolean }} args
 * @param {(line: string) => void} [log]
 * @param {{ render?: Function, sync?: Function, syncRoles?: Function, restart?: { run?: Function, wait?: Function } }} [deps] test seams for the steps that need a running install
 * @returns {Promise<{ exitCode: number }>}
 */
export async function runApply({ repoRoot, tenant: tenantId, class: restartClass, roles = false, compose: composeArg, dryRun = false, skipDoctor = false, skipSync = false }, log = console.log, deps = {}) {
  if (!["sync", "pictures", "render", "doctor"].includes(restartClass)) throw new CliError(`apply: --class must be sync, pictures, render or doctor, not "${restartClass}"`, { exitCode: 2 });
  const { tenant, tenantDir } = resolveTenant(tenantId);
  const compose = composeFileFor({ repoRoot, compose: composeArg });

  // `--class doctor`: only the health check. The Settings service runs it last, once the units a change added are installed.
  if (restartClass === "doctor") {
    if (dryRun) {
      log(`[dry-run] doctor --tenant ${tenantId} --compose ${compose}`);
      return { exitCode: 0 };
    }
    return runDoctor({ repoRoot, tenant: tenantId, compose }, log);
  }

  // `up` converges the roles itself, after its sync: only a render that stops short of its sync (`--skip-sync`) leaves them to this step.
  const rolesHere = roles && !(restartClass === "render" && !skipSync);

  if (dryRun) {
    if (restartClass === "render") log(`[dry-run] up --tenant ${tenantId} (render, recreate${skipSync ? "; the sync is the next step's" : `, sync, restart api${skipDoctor ? "" : ", doctor"}`})`);
    else {
      log(`[dry-run] render avatars --tenant ${tenantId} (a voice's picture is drawn before the sync uploads it)`);
      log(`[dry-run] sync --write --tenant ${tenantId}`);
      if (restartClass === "sync") log(`[dry-run] docker compose ... restart the head (the next head answers while it restarts; plain docker compose restart api where there is no door), then wait for it`);
    }
    if (rolesHere) log(`[dry-run] node src/render/sync-roles.mjs --write (VERA_TENANT_DIR=${tenantDir})`);
    return { exitCode: 0 };
  }

  // The installation's own check is told it is being changed, for as long as this takes.
  const done = holdMaintenance(deps.stateDir ?? defaultOutDir(tenantId), "apply");
  try {
    let exitCode = 0;
    if (restartClass === "render") {
      exitCode = (await runUp({ repoRoot, tenant: tenantId, compose, doctor: !skipDoctor, sync: !skipSync }, log)).exitCode;
    } else {
      // A voice's avatar (a glyph, a hue, an image the person uploaded) is drawn into `<tenant>/build/avatars`, which the sync uploads.
      // The sync keeps the picture an agent already has unless told otherwise, so it is told when the drawing just changed.
      const drawn = avatarDigests(tenantDir);
      await (deps.render ?? runRender)({ repoRoot, tenant: tenantId, target: "avatars" }, log);
      // A render that left its sync to this step recorded whether it drew a new picture (`--skip-sync`): its comparison counts too, and its
      // record goes only once the sync that uploads the pictures has succeeded.
      const stateDir = deps.stateDir ?? defaultOutDir(tenantId);
      const pending = avatarsPending(stateDir);
      const avatars = pending || avatarsChanged(drawn, avatarDigests(tenantDir));
      if (restartClass === "pictures" && !avatars) {
        log("no voice's picture changed");
        return { exitCode };
      }
      if (avatars) log("a voice's picture changed: the sync uploads the pictures again");
      const agentsFile = join(stateDir, AGENTS_FILE);
      const agentsBefore = existsSync(agentsFile) ? readFileSync(agentsFile, "utf8") : null;
      const synced = (deps.sync ?? runSync)({ repoRoot, tenant: tenantId, write: true, record: false, avatars }, log);
      if (synced.exitCode !== 0) throw new CliError(`sync-agents.mjs exited ${synced.exitCode}`, { exitCode: 1 });
      if (pending) clearAvatarsPending(stateDir);
      const recreated = await recreateForNewAgents({ repoRoot, tenantId, compose, outDir: stateDir, before: agentsBefore }, log, { render: deps.render, up: deps.up });
      if (!recreated && restartClass === "sync") await restartHead({ repoRoot, tenantId, compose }, log, deps.restart);
    }

    if (rolesHere) (deps.syncRoles ?? runSyncRoles)({ tenantDir }, log);
    return { exitCode };
  } finally {
    done();
  }
}
