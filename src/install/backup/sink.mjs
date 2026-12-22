// The directory a copy is written to. A directory this process can write is written directly; one it cannot (a Settings service sees only
// its own home, while the owner may name any directory of the machine) is written through a throwaway container that mounts it, as uid 1000, the
// user every service of the project runs as, so a directory that user cannot write is refused with the one command that fixes it.
//
// A destination `s3://bucket/prefix` is a bucket instead (`s3.mjs`), with the same four operations.
//
// A copy is written under `<name>.part` and renamed to `<name>` only when it is whole, so a directory never holds an archive that is not one, and
// pruning only ever touches names this product makes (`ARCHIVE_NAME`).
import { accessSync, constants, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { targetArgs } from "./helper.mjs";
import { ARCHIVE_NAME } from "./manifest.mjs";
import { badS3Destination, isS3Url, s3Access, s3Destination } from "./s3.mjs";

/** Directories a copy is never written to, whoever asks: the machine's own system directories and the engine's. */
const FORBIDDEN = ["/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var/lib", "/var/run"];

/** Why `dir` is neither a directory nor a bucket a copy may go to, or null. */
export const badDestination = (dir, options) => (isS3Url(dir) ? badS3Destination(dir) : badBackupDir(dir, options));

/** Why `dir` is not a directory a copy may go to, or null. `keepOut` lists directories that hold the installation's secrets (a copy and its key never sit together). */
export function badBackupDir(dir, { keepOut = [] } = {}) {
  if (typeof dir !== "string" || dir === "" || dir.includes("\0")) return "name a directory";
  if (!isAbsolute(dir)) return "the directory must be an absolute path";
  if (dir.split("/").includes("..")) return "the directory must not contain ..";
  if (/[,:\s"'\\]/.test(dir)) return "the directory's path may not contain spaces, commas, colons or quotes";
  const clean = resolve(normalize(dir));
  if (FORBIDDEN.some((f) => clean === f || (f !== "/" && clean.startsWith(`${f}${sep}`)))) return `${clean} is a system directory`;
  for (const secret of keepOut) {
    const s = resolve(secret);
    if (clean === s || clean.startsWith(`${s}${sep}`)) return `${clean} is where this installation keeps its keys: a copy must not sit beside them`;
  }
  return null;
}

const canWrite = (dir) => {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/**
 * @param {{ dir: string, docker: ReturnType<import("./docker.mjs").createDocker>, image?: string, directUnder?: string[], s3?: object }} where `s3` is how a bucket destination is reached (`s3Access`).
 */
export function backupDirectory({ dir, docker, image, directUnder, s3 }) {
  if (isS3Url(dir)) return s3Destination({ url: dir, access: s3 ?? s3Access() });
  // A service whose own filesystem is partly a tmpfs or a layer that is gone with the container must not write "directly" to a path that merely looks writable:
  // `directUnder` names the directories that are bind mounts of the machine's own (its home); anything else goes through a container that mounts the real path.
  const mayWriteDirectly = directUnder === undefined || directUnder.some((d) => resolve(dir) === resolve(d) || resolve(dir).startsWith(`${resolve(d)}${sep}`));
  const direct = () => {
    if (!mayWriteDirectly) return false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      return false;
    }
    return canWrite(dir);
  };
  const viaHelper = () => {
    if (!image) throw new Error(`${dir} cannot be written from here and no image is known to write it through`);
    return true;
  };
  const mode = direct() ? "direct" : viaHelper() ? "helper" : "none";

  return {
    mode,

    /** Whether a copy can be written here now: `null`, or what to do about it. A bind mount of a directory that does not exist is refused by the engine, which is the point: it is never made as root. */
    async probe() {
      if (mode === "direct") return canWrite(dir) ? null : `${dir} cannot be written by this service`;
      const r = await docker.run(targetArgs(dir, image, "probe"));
      if (r.code === 0) return null;
      const said = (r.stderr || r.stdout).trim();
      if (/bind source path does not exist|no such file/i.test(said)) return `${dir} does not exist on this machine: make it first (install -d -o 1000 -g 1000 ${dir})`;
      if (/permission denied|read-only/i.test(said)) return `${dir} is not writable by the user the services run as (uid 1000): chown 1000:1000 ${dir}`;
      return `${dir} cannot be written: ${said.split("\n").pop()}`;
    },

    /** A writable for the bytes of the copy `name`, and `finish()` to make it the copy once every byte is in. */
    open(name) {
      if (!ARCHIVE_NAME.test(name)) throw new Error(`${name} is not a name this product gives a copy`);
      let bytes = 0;
      const counter = new PassThrough();
      counter.on("data", (c) => { bytes += c.length; });
      if (mode === "direct") {
        const part = join(dir, `${name}.part`);
        const file = createWriteStream(part, { flags: "wx", mode: 0o600 });
        counter.pipe(file);
        const closed = new Promise((res, rej) => { file.on("finish", res); file.on("error", rej); counter.on("error", rej); });
        closed.catch(() => {});
        return {
          stream: counter,
          finish: async () => { await closed; renameSync(part, join(dir, name)); return { bytes }; },
          // The file may not be open yet (the stream opens it lazily): it is removed once it is closed, not before, or it would come back.
          // Resolves once the part is gone, so the caller can say "nothing is left" truthfully (it was fire and forget, and a failed backup was reported finished while its part was still there).
          abort: () =>
            new Promise((resolve) => {
              const remove = () => {
                rmSync(part, { force: true });
                resolve();
              };
              counter.destroy();
              if (file.closed) return remove();
              file.once("close", remove);
              file.destroy();
            }),
        };
      }
      // The bytes go to `<name>.part` in one container; only when they are all there does a second one rename it. A container that ends because its input did
      // (a backup that failed halfway) must never leave a file that has an archive's name.
      const done = docker.sink(targetArgs(dir, image, "write", [name]), `writing ${name} to ${dir}`, counter);
      done.catch(() => {});
      return {
        stream: counter,
        finish: async () => {
          await done;
          await docker.must(targetArgs(dir, image, "finish", [name]), `finishing ${name} in ${dir}`);
          return { bytes };
        },
        abort: () => {
          counter.destroy();
          const remove = () => docker.run(targetArgs(dir, image, "discard", [name]));
          return done.then(remove, remove);
        },
      };
    },

    /** The copies in the directory, newest first: `{ name, bytes, modifiedAt }`. */
    async list() {
      if (mode === "direct") {
        return readdirSync(dir)
          .filter((n) => ARCHIVE_NAME.test(n))
          .map((name) => {
            const s = statSync(join(dir, name));
            return { name, bytes: s.size, modifiedAt: s.mtime.toISOString() };
          })
          .sort((a, b) => (a.name < b.name ? 1 : -1));
      }
      const r = await docker.run(targetArgs(dir, image, "list"));
      if (r.code !== 0) throw new Error(`reading ${dir} failed: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
      return r.stdout.split("\n").filter(Boolean).map((line) => {
        const [name, bytes, at] = line.split("\t");
        return { name, bytes: Number(bytes), modifiedAt: new Date(Number(at) * 1000).toISOString() };
      }).filter((c) => ARCHIVE_NAME.test(c.name)).sort((a, b) => (a.name < b.name ? 1 : -1));
    },

    /** Removes the named copies (only names this product makes). */
    async remove(names) {
      const ok = names.filter((n) => ARCHIVE_NAME.test(n) && basename(n) === n);
      if (!ok.length) return;
      if (mode === "direct") {
        for (const n of ok) rmSync(join(dir, n), { force: true });
        return;
      }
      await docker.must(targetArgs(dir, image, "remove", ok), `removing old copies from ${dir}`);
    },
  };
}
