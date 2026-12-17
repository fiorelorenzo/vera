// Moving Hindsight's stored vectors to another embedding model, as a part of an update. Pure: no Docker, no files; `run.mjs` does what this says.
//
// A vector means something only to the model that made it. Hindsight keeps one 384-wide vector per memory (the old `bge-small` and the new `multilingual-e5-small` are both 384
// wide), so a server started on a new model over old vectors does not fail: it embeds the question with one model and compares it with vectors of another, and every recall
// answers with the wrong memories. The move therefore never happens under a running server. It is the `data` step of an update (`data.mjs`): Hindsight is stopped, its
// volume is copied aside (what puts the old model and the old vectors back when the update is undone, or a rollback is asked for), the vectors are re-embedded in a
// container of the same image on that volume, and only then do the services start, Hindsight on the new settings over vectors that match them.
//
// The re-embed is upstream's own (`hindsight-admin reembed`, `hindsight_api/admin/reembed.py`): a nullable `embedding_next` column, filled in batches from the text the write
// paths embed, vector indexes built on it, and a short lock that swaps it in for `embedding`; every step resumable. It leaves a write guard that refuses a vector from a server on
// another model, which `--finish` removes once every server is on the new one, and none is running here, so the same container removes it.

import { EMBEDDING_KEYS, embeddingOf } from "../../services/memory-gate/hindsight-compose.mjs";

/** The name of the throwaway container, fixed so a second one refuses to start beside a first that is still working on the same volume. */
export const REEMBED_CONTAINER = "vera-hindsight-reembed";

/** Where Hindsight's embedded Postgres keeps its instance: the one `hindsight-admin` starts and the container's `pg_ctl` stops. */
const PG0 = "/home/hindsight/.pg0";

/**
 * What the update does about Hindsight's embeddings: `{ from, to }` when the settings the previous release rendered and the ones this release renders name different models, else null.
 * No previous file means no Hindsight was rendered here (memory off): there is nothing to move. A file that does not name a model is Hindsight's own default, which is `local`.
 * @param {string | null} previousEnv - the text of `hindsight.env` before the render
 * @param {string | null} nextEnv - the text of `hindsight.env` after it
 * @returns {{ from: string, to: string } | null}
 */
export function embeddingMove(previousEnv, nextEnv) {
  const from = embeddingOf(previousEnv);
  const to = embeddingOf(nextEnv);
  if (from === null || to === null || from === to) return null;
  return { from, to };
}

/**
 * The container's own script: re-embed every schema, take the write guard off, and stop the embedded Postgres with a fast shutdown, so the container that starts next on the volume does
 * not begin with a crash recovery. `set -e` ends it at the first failing command, and the trap still stops Postgres: the exit status is the failing command's.
 * Batches of 128 and four of them at the model at once: the box is otherwise idle while Hindsight is stopped.
 */
export const REEMBED_SCRIPT = [
  "set -eu",
  `stop_pg() { for ctl in ${PG0}/installation/*/bin/pg_ctl; do "$ctl" -D ${PG0}/instances/hindsight/data stop -m fast -w >/dev/null 2>&1 || true; done; }`,
  "trap stop_pg EXIT",
  "hindsight-admin reembed --all-schemas --batch-size 128 --concurrency 4",
  "hindsight-admin reembed --all-schemas --finish",
].join("\n");

/**
 * `docker run` arguments for the re-embed: the image of the Hindsight being started, its volume mounted where the service mounts it, the embedding settings of the next render and
 * nothing else of its environment (no key: this container calls no model). Same user, capabilities, shared memory and memory ceiling as the service; it reaches the internet only for
 * the first download of the embedding model, into the volume (`HF_HOME`), which the service then finds in place.
 * @param {{ image: string, volume: string, nextEnv: string }} args - `nextEnv`: the text of the `hindsight.env` the release rendered
 */
export function reembedArgs({ image, volume, nextEnv }) {
  const given = Object.fromEntries(
    nextEnv.split("\n").filter((l) => l && !l.startsWith("#") && l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const env = EMBEDDING_KEYS.filter((key) => given[key] !== undefined).flatMap((key) => ["-e", `${key}=${given[key]}`]);
  return [
    "run", "--rm", "--init", "--name", REEMBED_CONTAINER, "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--memory", "3g", "--memory-swap", "3g", "--shm-size", "1g", "--pids-limit", "1024",
    "-v", `${volume}:${PG0}`, ...env, "--entrypoint", "sh", image, "-c", REEMBED_SCRIPT,
  ];
}

/** What a person is told about a finished re-embed: the schema lines `hindsight-admin` prints (`  public: swapped, 70778 rows embedded`), or the last line when it printed none. @param {string} stdout */
export function reembedSummary(stdout) {
  const lines = String(stdout).split("\n").map((l) => l.trim()).filter(Boolean);
  const done = lines.filter((l) => /^\S+: (swapped|already swapped|finished)\b/.test(l));
  return (done.length ? done : lines.slice(-1)).join("; ");
}
