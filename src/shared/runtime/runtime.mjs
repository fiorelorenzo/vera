// How a service runs a program over files that somebody else wrote: with an environment it was given whole, secrets that are neither an argument
// nor a variable, and limits on time and on what comes back. A caller holds this interface and never starts a process itself, so that where the
// program runs can change without the caller. It is not an adapter of `runner/runtime.mjs` (containers and the like): a child process has no
// image, limits or way out of its own.
//
// One adapter so far, `createProcessRuntime`: a child process of the service's own container. It confines NOTHING of its own: the program has
// no limit on memory or processes beyond the container's, reaches whatever network the container reaches (the services run on the host's
// network, so every loopback service too) and reads and writes whatever the service can. The only walls are Docker's around the whole service
// (compose.yml: a read-only root, no capability, limits on memory and processes, one writable volume). It is right for a program the service
// trusts, reading data it does not. It must NEVER run code of a repository (a project's checks, its scripts, its build): those run in the
// workspace service's sandbox (`services/workspace/check.mjs`), a container of its own with no key, its own limits and a list of hosts.
import { spawn } from "node:child_process";

/** What of stderr is kept: enough for the line that says why, never a flood a hostile input can grow. */
const STDERR_BYTES = 16 * 1024;

/**
 * @typedef {object} RunRequest
 * @property {string} program a name the adapter knows, never a path a caller's data chose
 * @property {string[]} args
 * @property {string} cwd
 * @property {Record<string, string>} env the whole environment: nothing of the service's own is inherited
 * @property {string[]} [secrets] lines the program reads from file descriptor 3, one `read` each
 * @property {string} [input] its standard input
 * @property {number} timeoutMs
 * @property {number} [maxBytes] stdout kept; the program is stopped past it and the answer says `truncated`
 * @property {(chunk: Buffer) => boolean | void} [onData] takes stdout as it arrives instead of keeping it; `true` stops the program
 * @property {AbortSignal} [signal] stops the program
 *
 * @typedef {object} RunResult
 * @property {number | null} code null when the program was stopped
 * @property {Buffer} stdout
 * @property {string} stderr
 * @property {boolean} truncated stopped because `maxBytes` or `onData` said so
 * @property {boolean} timedOut
 * @property {boolean} aborted stopped by `signal`
 */

/** @param {{ programs?: Record<string, string> }} [options] the programs it runs, by name */
export function createProcessRuntime({ programs = { git: "git" } } = {}) {
  /** @param {RunRequest} request @returns {Promise<RunResult>} */
  function run({ program, args, cwd, env, secrets, input, timeoutMs, maxBytes = 1024 * 1024, onData, signal }) {
    const file = programs[program];
    if (!file) return Promise.reject(new Error(`this runtime runs no program called ${program}`));
    return new Promise((resolve, reject) => {
      const flags = { truncated: false, timedOut: false, aborted: false };
      const out = [];
      const err = [];
      let outBytes = 0;
      let errBytes = 0;
      // A group of its own, so that stopping it stops what it started too (git's helpers).
      const child = spawn(file, args, { cwd, env, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe", secrets ? "pipe" : "ignore"] });
      const stop = (why) => {
        flags[why] = true;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const timer = setTimeout(() => stop("timedOut"), timeoutMs);
      const onAbort = () => stop("aborted");
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk) => {
        if (flags.truncated) return;
        if (onData) {
          if (onData(chunk) === true) stop("truncated");
          return;
        }
        const room = maxBytes - outBytes;
        out.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        outBytes += Math.min(chunk.length, room);
        if (chunk.length > room) stop("truncated");
      });
      child.stderr.on("data", (chunk) => {
        if (errBytes >= STDERR_BYTES) return;
        err.push(chunk.subarray(0, STDERR_BYTES - errBytes));
        errBytes += chunk.length;
      });
      // A program that ends without reading what it was given is not an error.
      if (input !== undefined) child.stdin.on("error", () => {}).end(input);
      if (secrets) child.stdio[3].on("error", () => {}).end(`${secrets.join("\n")}\n`);
      child.on("error", (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), ...flags });
      });
    });
  }
  return { run };
}
