// What is left of the Cloudflare tunnel on an installation that ran it: its container and the two things the render wrote for it. The person moves the tenant off the tunnel on the
// release that still has it, where `up -d` leaves the container of a profile that was turned off running, and the next release's compose file does not name it: a public door nobody
// asked for stays open. An update (after its check) and a re-run of the installer call this; it asks the engine for what is there, so an installation with nothing left runs no `rm`.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The compose service the tunnel ran as. */
export const RETIRED_TUNNEL_SERVICE = "tunnel";

/** What the render wrote for it, in the state directory: the token or credentials, and the routes. */
const FILES = ["tunnel.env", "tunnel"];

/**
 * A removal the engine refuses is said, with the command to finish by hand, and the files stay for the next run: the release is in place either way.
 *
 * @param {Object} deps
 * @param {(args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} deps.docker - the engine's CLI; every call is judged here.
 * @param {string} deps.stateDir - the installation's state directory.
 * @param {(line: string) => void} deps.say
 */
export async function retireTunnel({ docker, stateDir, say }) {
  const failed = (what, r) => say(`could not ${what} of the Cloudflare tunnel (${(r.stderr || r.stdout).trim().split("\n").pop()}): it may still be a public door. Remove it by hand: docker rm -f vera-tunnel`);
  const listed = await docker(["ps", "-aq", "--filter", "label=com.docker.compose.project=vera", "--filter", `label=com.docker.compose.service=${RETIRED_TUNNEL_SERVICE}`]);
  if (listed.code !== 0) return failed("look for the container", listed);
  const ids = listed.stdout.split("\n").filter(Boolean);
  if (ids.length) {
    const removed = await docker(["rm", "-f", ...ids]);
    if (removed.code !== 0) return failed("remove the container", removed);
  }
  const files = FILES.filter((name) => existsSync(join(stateDir, name)));
  for (const name of files) rmSync(join(stateDir, name), { recursive: true, force: true });
  if (ids.length || files.length) say(`the Cloudflare tunnel is retired: ${[...(ids.length ? ["its container"] : []), ...files].join(", ")} removed. Delete its token or credentials file and the tunnel at Cloudflare yourself`);
}
