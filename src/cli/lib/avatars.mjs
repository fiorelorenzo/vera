// did a voice's picture change since the last time the sync uploaded it? `sync-agents.mjs` uploads a voice's avatar only
// when the agent has none (each upload stores a new timestamped file, so uploading unchanged art on every run would leak disk), and
// replaces it only under `--avatars`. A picture changed in Settings (a new kind, hue or image) is drawn into `build/avatars` by
// the render, so the comparison to make is between what that folder held before the render and what it holds after: a different
// PNG is a different picture, and only then does the sync that follows get `--avatars`.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `{ <voice id>: <sha256 of its PNG> }` for the avatars drawn into `<tenantDir>/build/avatars`; `{}` before the first render. */
export function avatarDigests(tenantDir) {
  const dir = join(tenantDir, "build", "avatars");
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.endsWith(".png"))
      .sort()
      .map((name) => [name.slice(0, -4), createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]),
  );
}

/** Whether any voice has a picture `after` that it did not have `before` (a new voice counts: it has none uploaded either). */
export const avatarsChanged = (before, after) => Object.entries(after).some(([voice, digest]) => before[voice] !== digest);

// The before-and-after comparison is only there in the run that drew the picture. A render that leaves its sync to a later step (`apply --class render
// --skip-sync`), and a sync that fails, leave the need recorded in the state directory, and the sync that comes next takes it.
const PENDING = "avatars.pending";

/** Records that the pictures changed for the sync that runs next. */
export function markAvatarsPending(stateDir) {
  writeFileSync(join(stateDir, PENDING), "an agent's picture was drawn that the head does not have yet\n");
}

/** Whether a render recorded a picture change that no sync has uploaded yet. */
export const avatarsPending = (stateDir) => existsSync(join(stateDir, PENDING));

/** Forgets the record, once the sync that uploaded the pictures has succeeded. */
function clearAvatarsPending(stateDir) {
  rmSync(join(stateDir, PENDING), { force: true });
}

/**
 * Runs the sync that uploads pictures, `changed` saying this run drew a new one: the need is recorded before the sync and forgotten
 * only once it succeeded, so a sync that fails leaves it for whatever syncs next, whose own drawing is the same picture again.
 * @param {string} stateDir
 * @param {boolean} changed
 * @param {(avatars: boolean) => { exitCode: number }} sync
 */
export function uploadingPictures(stateDir, changed, sync) {
  const avatars = changed || avatarsPending(stateDir);
  if (avatars) markAvatarsPending(stateDir);
  const result = sync(avatars);
  if (avatars && result.exitCode === 0) clearAvatarsPending(stateDir);
  return result;
}
