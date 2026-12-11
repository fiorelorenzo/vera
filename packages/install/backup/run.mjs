// LOR-778: writing a backup. The plan (`sources.mjs`, or `devbox.mjs` for the one-time import of this box's devbox layout) is a list of groups;
// each group stops what writes the files it reads, reads them into the archive and starts again what it stopped, so the head is down only while
// its own database and files are read, and Hindsight while its volume is. A failure at any point starts again what was stopped, and leaves no
// archive: the file is written under a name that is not an archive's and renamed only when it is whole.
import { buildManifest } from "./manifest.mjs";
import { createArchiveWriter } from "./format.mjs";

/** A backup that cannot be taken, with the one thing to do about it. */
export class BackupError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackupError";
  }
}

const mib = (n) => `${(n / 1024 / 1024).toFixed(n > 10 * 1024 * 1024 ? 0 : 1)} MiB`;

/**
 * @param {object} args
 * @param {{ tenantId: string, source: object, version?: string }} args.about
 * @param {{ quiesce: string[], steps: { meta: object, open: () => AsyncIterable<Buffer> }[] }[]} args.groups
 * @param {import("node:stream").Writable} args.sink - where the encrypted bytes go.
 * @param {import("./format.mjs").Secret} args.secret
 * @param {ReturnType<import("./docker.mjs").createDocker>} args.docker
 * @param {"stop" | "refuse"} [args.whenBusy] - what to do with a writer that is running: stop it for the copy (an installation of this product), or refuse (a machine this product only reads).
 * @param {(line: string) => void} [args.log]
 * @param {(phase: string) => void} [args.phase] - the current step in words, for a caller that shows progress.
 */
export async function writeBackup({ about, groups, sink, secret, docker, whenBusy = "stop", log = () => {}, phase = () => {} }) {
  const entries = groups.flatMap((g) => g.steps.map((s) => s.meta));
  const manifest = buildManifest({ ...about, entries });

  // Before anything is written: a writer that must stop and may not is a refusal, not a half copy.
  const busy = [];
  for (const group of groups) for (const name of group.quiesce) if (await docker.isRunning(name)) busy.push(name);
  if (whenBusy === "refuse" && busy.length) {
    throw new BackupError(`${[...new Set(busy)].join(", ")} ${busy.length === 1 ? "is" : "are"} running and writing the files that would be copied: stop ${busy.length === 1 ? "it" : "them"} first (docker stop ${[...new Set(busy)].join(" ")}) for a copy that is whole, or pass --quiesce to let this command stop ${busy.length === 1 ? "it" : "them"} for the copy and start ${busy.length === 1 ? "it" : "them"} again`);
  }

  const writer = await createArchiveWriter(sink, secret);
  const sizes = [];
  let stopped = [];
  const startAgain = async () => {
    const names = stopped;
    stopped = [];
    if (names.length) {
      log(`starting ${names.join(", ")} again`);
      await docker.start(names);
    }
  };
  try {
    await writer.addBuffer({ kind: "manifest", key: "manifest" }, Buffer.from(JSON.stringify(manifest)));
    for (const group of groups) {
      const running = [];
      for (const name of group.quiesce) if (await docker.isRunning(name)) running.push(name);
      if (running.length) {
        log(`stopping ${running.join(", ")} for the copy`);
        stopped = running;
        await docker.stop(running);
      }
      try {
        for (const step of group.steps) {
          const label = `${step.meta.kind}:${step.meta.key}`;
          phase(label);
          const { bytes } = await writer.add(step.meta, step.open());
          sizes.push({ kind: step.meta.kind, key: step.meta.key, bytes });
          log(`${label}: ${mib(bytes)}`);
        }
      } finally {
        await startAgain();
      }
    }
    phase("closing");
    await writer.close();
  } catch (err) {
    writer.abort(err);
    await startAgain().catch((e) => log(`could not start ${stopped.join(", ")} again: ${e.message}`));
    throw err;
  }
  return { manifest, sizes, bytes: sizes.reduce((n, s) => n + s.bytes, 0) };
}
