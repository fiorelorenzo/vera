// writing a backup. The plan (`sources.mjs`) is a list of steps, read into the archive one after the other. Nothing is stopped or started: the installation runs
// while it is copied. A failure at any point leaves no archive: the file is written under a name that is not an archive's and renamed only when it is whole.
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
 * @param {{ tenantId: string, version?: string }} args.about
 * @param {{ meta: object, open: () => AsyncIterable<Buffer> }[]} args.steps
 * @param {import("node:stream").Writable} args.sink - where the encrypted bytes go.
 * @param {import("./format.mjs").Secret} args.secret
 * @param {(line: string) => void} [args.log]
 * @param {(phase: string) => void} [args.phase] - the current step in words, for a caller that shows progress.
 * @returns the manifest, the size of each entry and `warnings`: what a step said while it was read that the copy is not a snapshot of (`[{ entry, text }]`), also given to `log`.
 *   The manifest is the first entry and is written before anything is read, so a warning cannot be on its entry: it is on this result.
 */
export async function writeBackup({ about, steps, sink, secret, log = () => {}, phase = () => {} }) {
  const manifest = buildManifest({ ...about, entries: steps.map((s) => s.meta) });

  const writer = await createArchiveWriter(sink, secret);
  const sizes = [];
  const warnings = [];
  try {
    await writer.addBuffer({ kind: "manifest", key: "manifest" }, Buffer.from(JSON.stringify(manifest)));
    for (const step of steps) {
      const label = `${step.meta.kind}:${step.meta.key}`;
      phase(label);
      const report = (text) => {
        warnings.push({ entry: label, text });
        log(`warning: ${label}: ${text}`);
      };
      const { bytes } = await writer.add(step.meta, step.open(report));
      sizes.push({ kind: step.meta.kind, key: step.meta.key, bytes });
      log(`${label}: ${mib(bytes)}`);
    }
    phase("closing");
    await writer.close();
  } catch (err) {
    writer.abort(err);
    throw err;
  }
  return { manifest, sizes, warnings, bytes: sizes.reduce((n, s) => n + s.bytes, 0) };
}
