// What the Settings page says of the desktops besides their switch: what keeps them from opening, and what turning them off would close or leave.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopImageProblem } from "../../install/desktop-image.mjs";
import { DRAFT_MS } from "../workspace/desktop-drafts.mjs";
import { DESKTOP_DIR, DRAFT_DIR } from "../workspace/desktop-shape.mjs";

const list = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const kept = (file, now) => {
  try {
    return now - Date.parse(JSON.parse(readFileSync(file, "utf8")).savedAt) < DRAFT_MS;
  } catch {
    return false;
  }
};

/**
 * @param {{ outDir: string, workspaceDir: string, tenantId: string, now?: number }} where
 * @returns {{ problem: "none" | "download" | "room" | "host" | null, open: number, drafts: number }} `open` counts the directories of open desktops, `drafts` the unsaved work still kept
 */
export function desktopStatus({ outDir, workspaceDir, tenantId, now = Date.now() }) {
  const desktops = join(workspaceDir, DESKTOP_DIR);
  const drafts = join(workspaceDir, DRAFT_DIR);
  return {
    problem: desktopImageProblem(outDir)?.reason ?? null,
    open: list(desktops).flatMap((person) => list(join(desktops, person)).flatMap((voice) => list(join(desktops, person, voice)))).length,
    drafts: list(drafts).flatMap((person) => list(join(drafts, person, tenantId)).filter((voice) => kept(join(drafts, person, tenantId, voice, "draft.json"), now))).length,
  };
}
