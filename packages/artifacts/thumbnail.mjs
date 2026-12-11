// Renders `thumb.png` for a staged artifact with headless Chrome, from a file:// URL and a throwaway
// profile. Best effort: a box with no Chrome publishes without a thumbnail and says so in the publish answer.
//
// The page is written by an agent and its script runs here, so the browser is given nothing to reach:
// every host name resolves to nothing, every request is sent to a proxy that is not there (the
// `<-loopback>` bypass entry removes Chrome's implicit "never proxy localhost", so 127.0.0.1 and the
// box's own services are refused too), the profile is a directory of its own, and the sandbox stays on.
// JavaScript stays on on purpose: a page that draws its sheet with a script would otherwise be a blank
// thumbnail. file:// documents are each their own origin in Chrome, so a script cannot read a sibling
// or any other file.
import { execFile } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CANDIDATES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

function findChrome(env) {
  if (env.ARTIFACTS_CHROME) return env.ARTIFACTS_CHROME;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    for (const name of CANDIDATES) {
      const candidate = path.join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /** Not here. */
      }
    }
  }
  return null;
}

/** `(stageDir) => Promise<string|null>`: an error text, or null when `thumb.png` was written. */
export function createChromeThumbnailer({ env = process.env, timeoutMs = 60_000 } = {}) {
  return (stage) =>
    new Promise((resolve) => {
      const chrome = findChrome(env);
      if (!chrome) return resolve("no Chrome on this box");
      const profile = mkdtempSync(path.join(env.TMPDIR ?? tmpdir(), "artifacts-chrome-"));
      const out = path.join(stage, "thumb.png");
      const args = ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`,
        "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>",
        "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--disable-default-apps", "--disable-dev-shm-usage", "--no-pings", "--window-size=1280,800", "--force-device-scale-factor=0.5", "--virtual-time-budget=4000", `--screenshot=${out}`, pathToFileURL(path.join(stage, "index.html")).href];
      execFile(chrome, args, { timeout: timeoutMs, killSignal: "SIGKILL" }, (error) => {
        rmSync(profile, { recursive: true, force: true });
        try {
          if (statSync(out).size > 0) return resolve(null);
        } catch {
          /** No screenshot. */
        }
        resolve(error?.killed ? `Chrome timed out after ${timeoutMs / 1000}s` : `Chrome produced no screenshot${error ? ` (${error.code ?? error.message})` : ""}`);
      });
    });
}
