// `veractl apply --tenant <id> --class sync|pictures|render|access|doctor [--roles] [--skip-doctor] [--dry-run]`: what the Settings service asks the
// host to do after it committed a change, one command so the service never composes host steps itself.
//
//   --class sync     the change is to agents (a voice, its prompt, its tools, its picture): draw the avatars, `sync --write`, then have the head take the
//                    new modelSpecs (`refreshHead`: with no restart where it can, else restarted behind the door, `head-roll.mjs`). `veractl up` ends the same way.
//   --class pictures only a voice's still picture changed (it was given a face, or gave one up): draw the avatars and, when a PNG differs,
//                    `sync --write` them, with nothing restarted: the head serves each agent's current picture (`tenantFace.js`, `liveIcons`).
//   --class access   people were added to roles and nothing else: the head's live view (`live/access.json`, render target `access`) is written and the roles
//                    converged (`sync-roles --write`), with nothing restarted; when the roles cannot be set the view is put back, so the job fails with nothing
//                    half done and is run again. A head that does not read that view (an earlier release's), or that started with
//                    anything else different from the file (an earlier change not applied to it), is brought up as for `render`.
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
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./errors.mjs";
import { runSync } from "./sync.mjs";
import { avatarDigests, avatarsChanged, avatarsPending, uploadingPictures } from "./avatars.mjs";
import { defaultOutDir, liveAccessFile, runRender } from "./render.mjs";
import { AGENTS_FILE, recreateForNewAgents, refreshHead, runningHeadAccess, runSyncRoles, runUp } from "./up.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";
import { isDeepStrictEqual } from "node:util";
import { accessForHead, withoutMembers } from "../../tenant/access-export.mjs";
import { runDoctor, composeFileFor } from "./doctor.mjs";

/**
 * @param {{ repoRoot: string, tenant: string, class: "sync"|"pictures"|"render"|"doctor", roles?: boolean, compose?: string, dryRun?: boolean, skipDoctor?: boolean, skipSync?: boolean }} args
 * @param {(line: string) => void} [log]
 * @param {{ render?: Function, sync?: Function, syncRoles?: Function, restart?: { run?: Function, wait?: Function } }} [deps] test seams for the steps that need a running install
 * @returns {Promise<{ exitCode: number }>}
 */
export async function runApply({ repoRoot, tenant: tenantId, class: restartClass, roles = false, compose: composeArg, dryRun = false, skipDoctor = false, skipSync = false }, log = console.log, deps = {}) {
  if (!["sync", "pictures", "render", "access", "doctor"].includes(restartClass)) throw new CliError(`apply: --class must be sync, pictures, render, access or doctor, not "${restartClass}"`, { exitCode: 2 });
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

  if (restartClass === "access") {
    if (dryRun) {
      log(`[dry-run] render access --tenant ${tenantId} (who holds which role, where the running head reads it)`);
      log(`[dry-run] node src/render/sync-roles.mjs --write (VERA_TENANT_DIR=${tenantDir})`);
      return { exitCode: 0 };
    }
    const outDir = deps.stateDir ?? defaultOutDir(tenantId);
    const done = holdMaintenance(outDir, "apply");
    try {
      // As the head would have read it from its environment, so the two compare value by value.
      const next = JSON.parse(JSON.stringify(accessForHead(tenant)));
      const running = (deps.headAccess ?? runningHeadAccess)();
      if (running === null || !isDeepStrictEqual(withoutMembers(running), withoutMembers(next))) {
        log("the running head cannot take this as it runs: it is brought up on the new configuration");
        return await (deps.up ?? runUp)({ repoRoot, tenant: tenantId, compose, doctor: false }, log);
      }
      const file = liveAccessFile(outDir);
      const was = existsSync(file) ? readFileSync(file) : null;
      await (deps.render ?? runRender)({ repoRoot, tenant: tenantId, target: "access", out: outDir }, log);
      try {
        (deps.syncRoles ?? runSyncRoles)({ tenantDir }, log);
      } catch (error) {
        if (was === null) rmSync(file, { force: true });
        else {
          writeFileSync(`${file}.tmp`, was);
          renameSync(`${file}.tmp`, file);
        }
        log("the roles could not be set in the head, so it was told nothing new: try again once it answers");
        throw error;
      }
      return { exitCode: 0 };
    } finally {
      done();
    }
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
      exitCode = (await runUp({ repoRoot, tenant: tenantId, compose, doctor: !skipDoctor, sync: !skipSync, live: true }, log)).exitCode;
    } else {
      // A voice's avatar (a glyph, a hue, an image the person uploaded) is drawn into `<tenant>/build/avatars`, which the sync uploads.
      // The sync keeps the picture an agent already has unless told otherwise, so it is told when the drawing just changed.
      const drawn = avatarDigests(tenantDir);
      await (deps.render ?? runRender)({ repoRoot, tenant: tenantId, target: "avatars" }, log);
      // A picture an earlier step or a failed sync left to upload counts with what this one drew (`uploadingPictures`).
      const stateDir = deps.stateDir ?? defaultOutDir(tenantId);
      const changed = avatarsChanged(drawn, avatarDigests(tenantDir));
      if (restartClass === "pictures" && !changed && !avatarsPending(stateDir)) {
        log("no voice's picture changed");
        return { exitCode };
      }
      const agentsFile = join(stateDir, AGENTS_FILE);
      const agentsBefore = existsSync(agentsFile) ? readFileSync(agentsFile, "utf8") : null;
      const synced = uploadingPictures(stateDir, changed, (avatars) => {
        if (avatars) log("a voice's picture changed: the sync uploads the pictures again");
        return (deps.sync ?? runSync)({ repoRoot, tenant: tenantId, write: true, record: false, avatars }, log);
      });
      if (synced.exitCode !== 0) throw new CliError(`sync-agents.mjs exited ${synced.exitCode}`, { exitCode: 1 });
      const recreated = await recreateForNewAgents({ repoRoot, tenantId, compose, outDir: stateDir, before: agentsBefore }, log, { render: deps.render, up: deps.up });
      if (!recreated && restartClass === "sync") await refreshHead({ repoRoot, tenantId, compose }, log, { ask: deps.ask, restart: deps.restart });
    }

    if (rolesHere) (deps.syncRoles ?? runSyncRoles)({ tenantDir }, log);
    return { exitCode };
  } finally {
    done();
  }
}
