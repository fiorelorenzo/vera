// Moving Hindsight's stored vectors to another embedding model, as a part of an update.
//
// A vector means something only to the model that made it. Hindsight keeps one 384-wide vector per memory (the old `bge-small` and the new `multilingual-e5-small` are both 384
// wide), so a server started on a new model over old vectors does not fail: it embeds the question with one model and compares it with vectors of another, and every recall
// answers with the wrong memories. Three things keep that from happening.
//
// 1. A stamp (`<state>/update/hindsight-embedding.json`) names the model the vectors in the volume belong to. It changes only after a re-embed has finished (an update's `finish`) and
//    it is written before a render can change the model Hindsight is configured with, so it is the same after a render that failed halfway as before it. What moves is what the stamp
//    says against what the render names (`settleStamp`), never what one file said against another. Every render goes through `settleStamp` and refuses a model the stamp does
//    not name, unless it is the update's own render (`ALLOW_MOVE`), which then does the re-embed.
// 2. The move never happens under a running server. It is the `data` step of an update (`data.mjs`): Hindsight is stopped, its volume is copied aside (what puts the old model and
//    the old vectors back when the update is undone), the vectors are re-embedded in a container of the same image on that volume, and only then do the services start, Hindsight
//    on the new settings over vectors that match them. Upstream's write guard, which refuses a vector from a server on another model, stays until the new Hindsight answers
//    (`finishArgs`), so a server that is not on the new model can write nothing in between.
// 3. A backup says which model its Hindsight volume was made with, and a restore onto a release that renders another one is refused (`src/install/backup`).
//
// The re-embed is upstream's own (`hindsight-admin reembed`, `hindsight_api/admin/reembed.py`): a nullable `embedding_next` column, filled in batches from the text the write
// paths embed, vector indexes built on it, and a short lock that swaps it in for `embedding`; every step resumable.
//
// With an outside database (`memory.database.url`) the vectors are not in the volume, which then holds only the model's cache: the container is given the database's URL, or it
// would re-embed the bundled Postgres it finds the remains of in the volume, or an empty one of its own, and the stamp would say the outside vectors had moved.
import { EMBEDDING_KEYS, HINDSIGHT_NETWORK, embeddingOf, embeddingSettings } from "../../services/memory-gate/hindsight-compose.mjs";
import { DATABASE_ENV, databaseUrlOf } from "../../services/memory-gate/hindsight-database.mjs";
import { readJson, updatePaths, writeJson } from "./state.mjs";

/** The name of the throwaway container, fixed so a second one refuses to start beside a first that is still working on the same volume. */
export const REEMBED_CONTAINER = "vera-hindsight-reembed";
export const HINDSIGHT_CONTAINER = "vera-hindsight";

/** The environment name the update's own render is given: a render that finds the stamp on another model than it names is the move, and may go on. */
export const ALLOW_MOVE = "VERA_ALLOW_EMBEDDING_MOVE";

/** The model every installation's vectors belonged to before the stamp existed: Hindsight's own default provider with the image's model. */
export const LEGACY_EMBEDDING = "local:default";

/** The model this release renders Hindsight with. */
export const renderedEmbedding = () => embeddingOf(Object.entries(embeddingSettings()).map(([k, v]) => `${k}=${v}`).join("\n"));

/** Where Hindsight's embedded Postgres keeps its instance: the one `hindsight-admin` starts and the container's `pg_ctl` stops. */
const PG0 = "/home/hindsight/.pg0";

export const readStamp = (state) => {
  const model = readJson(updatePaths(state).embeddingStamp)?.model;
  return typeof model === "string" && model ? model : null;
};
export const writeStamp = (state, model) => writeJson(updatePaths(state).embeddingStamp, { model });

/**
 * Called by every render before it writes `hindsight.env`: which model the vectors belong to, recorded before anything changes, and whether this render may change it.
 * No stamp and no earlier file is a first render, and the vectors, if any, will be made with the model it names. No stamp and an earlier file is an installation from before the
 * stamp: its vectors belong to what that file named, and that is written down first. A stamp that is not the model this render names is refused unless `allowMove` (the update).
 * @param {{ state: string, previousEnv: string | null, nextEnv: string, allowMove?: boolean }} args - the text of `hindsight.env` before this render writes it, and the one it will write
 * @returns {{ from: string, to: string } | null} the move this render makes, or null
 */
export function settleStamp({ state, previousEnv, nextEnv, allowMove = false }) {
  const to = embeddingOf(nextEnv);
  let from = readStamp(state);
  if (from === null) {
    from = embeddingOf(previousEnv) ?? to;
    writeStamp(state, from);
  }
  if (from === to) return null;
  if (!allowMove) {
    throw new Error(
      `render: the vectors in Hindsight's volume were made by ${from} and this release configures ${to}; a server on one over the other answers every recall with the wrong memories. ` +
        "Only an update re-embeds them, with Hindsight stopped: run `veractl update` (it does so even when no newer release is published, and then only for this); a render, `up` or a switch by hand must not be what starts it",
    );
  }
  return { from, to };
}

/** Whether the vectors in the volume belong to another model than this release renders: what an update of the release that runs now is for. */
export const needsReembed = (state) => {
  const stamp = readStamp(state);
  return stamp !== null && stamp !== renderedEmbedding();
};

/** The same from a stamp already written and the text of the file a render wrote: what an update has to move, or null. */
export function embeddingMove(stamp, renderedEnv) {
  const to = embeddingOf(renderedEnv);
  if (stamp === null || to === null || stamp === to) return null;
  return { from: stamp, to };
}

/**
 * The container's own script: re-embed every schema and stop the embedded Postgres with a fast shutdown, so the container that starts next on the volume does not begin with a
 * crash recovery. `set -e` ends it at the first failing command, and the trap still stops Postgres: the exit status is the failing command's. The write guard is left in place:
 * it comes off when the new Hindsight answers (`finishArgs`). Batches of `REEMBED_BATCH` rows from the database, `REEMBED_CONCURRENCY` of them at the model at once.
 *
 * What bounds the memory (measured 2026-12-17 on 16,000 synthetic memories of the live archive's lengths, and on 70,778 in a throwaway volume): the process holds about 1 GB before it embeds
 * anything (the image imports torch), and each batch at the model adds activations that grow with the batch and with the longest text in it, up to 512 tokens. Hindsight's own
 * batch of 32 texts with four calls at once peaked at 3.3 GB and killed the first re-embed of the live archive in a 3 GB container; a batch of 8 texts and two calls at once
 * peaked at 1.5 GB and ran faster (112 against 80 memories a second), because less of each batch is padding. The vectors are the same: the pooling masks the padding.
 */
export const REEMBED_BATCH = 128;
export const REEMBED_CONCURRENCY = 2;
/** The texts the ONNX model takes in one forward pass during the re-embed (Hindsight's default is 32). */
export const REEMBED_ONNX_BATCH = 8;
/**
 * The container's memory ceiling, swap included. The rehearsal on 70,778 memories and 34 mental models of up to 400,000 characters measured 1.34 GB of anonymous memory and a
 * `memory.peak` of 2.4 to 2.7 GB with the page cache of the volume counted, which the kernel gives back before it kills anything: 3 GB is twice the anonymous peak.
 */
export const REEMBED_MEMORY = "3g";
const REEMBED_COMMAND = `hindsight-admin reembed --all-schemas --batch-size ${REEMBED_BATCH} --concurrency ${REEMBED_CONCURRENCY}`;
export const REEMBED_SCRIPT = [
  "set -eu",
  `stop_pg() { for ctl in ${PG0}/installation/*/bin/pg_ctl; do "$ctl" -D ${PG0}/instances/hindsight/data stop -m fast -w >/dev/null 2>&1 || true; done; }`,
  "trap stop_pg EXIT",
  REEMBED_COMMAND,
].join("\n");

/**
 * `docker run` arguments for the re-embed: the image of the Hindsight being started, its volume mounted where the service mounts it, the embedding settings of the next render and
 * nothing else of its environment (no key: this container calls no model). Same user, capabilities, shared memory and memory ceiling as the service; it reaches the internet only for
 * the first download of the embedding model, into the volume (`HF_HOME`), which the service then finds in place. For an outside database the container is also given its URL, by name
 * (the caller puts the value in the docker client's environment: it holds a password), and sits on Hindsight's bridge.
 * @param {{ image: string, volume: string, nextEnv: string }} args - `nextEnv`: the text of the `hindsight.env` the release rendered
 */
export function reembedArgs({ image, volume, nextEnv }) {
  const given = Object.fromEntries(
    nextEnv.split("\n").filter((l) => l && !l.startsWith("#") && l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  /* `HF_HUB_OFFLINE` goes with them on a host whose model came from local files (`embedding-model.mjs`). */
  const env = [...EMBEDDING_KEYS, "HF_HUB_OFFLINE"].filter((key) => given[key] !== undefined).flatMap((key) => ["-e", `${key}=${given[key]}`]);
  env.push("-e", `HINDSIGHT_API_EMBEDDINGS_ONNX_BATCH_SIZE=${REEMBED_ONNX_BATCH}`);
  const outside = databaseUrlOf(nextEnv) !== null;
  // Where the drivers find the certificate authorities, which a `verify-full` URL needs (`hindsightEnv`).
  if (outside) env.push("--network", HINDSIGHT_NETWORK.name, "-e", DATABASE_ENV, ...(given.PGSSLROOTCERT === undefined ? [] : ["-e", `PGSSLROOTCERT=${given.PGSSLROOTCERT}`]));
  return [
    "run", "--rm", "--init", "--name", REEMBED_CONTAINER, "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--memory", REEMBED_MEMORY, "--memory-swap", REEMBED_MEMORY, "--shm-size", "1g", "--pids-limit", "1024",
    "-v", `${volume}:${PG0}`, ...env, "--entrypoint", "sh", image, "-c", outside ? `set -eu\n${REEMBED_COMMAND}` : REEMBED_SCRIPT,
  ];
}

/** Removes the write guard upstream's re-embed leaves, in the running Hindsight, once it answers on the new model. */
export const finishArgs = () => ["exec", HINDSIGHT_CONTAINER, "hindsight-admin", "reembed", "--all-schemas", "--finish"];

/** What a person is told about a finished re-embed: the schema lines `hindsight-admin` prints (`  public: swapped, 70778 rows embedded`), or the last line when it printed none. @param {string} stdout */
export function reembedSummary(stdout) {
  const lines = String(stdout).split("\n").map((l) => l.trim()).filter(Boolean);
  const done = lines.filter((l) => /^\S+: (swapped|already swapped|finished)\b/.test(l));
  return (done.length ? done : lines.slice(-1)).join("; ");
}

/**
 * The room the update needs on the disk the volume is on: the copy aside, and the re-embed's second vector column, its indexes and the write-ahead log, which together were measured
 * at under a tenth of the volume; the model is 118 MB. Twice the volume and a gigabyte is the margin: a full disk takes the head's database down with it.
 */
export const spaceNeededKb = (usedKb) => 2 * usedKb + 1024 * 1024;

/** The two numbers `probeArgs` prints: what the volume holds and what its disk has left, in KB. */
export const SPACE_SCRIPT = "du -sk /v | cut -f1; df -Pk /v | tail -1 | tr -s ' ' | cut -d' ' -f4";
export const probeArgs = (image, volume) => ["run", "--rm", "--network", "none", "--user", "0", "--cap-drop", "ALL", "--cap-add", "DAC_READ_SEARCH", "--cap-add", "DAC_OVERRIDE", "--security-opt", "no-new-privileges:true", "-v", `${volume}:/v:ro`, "--entrypoint", "sh", image, "-c", SPACE_SCRIPT];

/** @returns {{ usedKb: number, availKb: number } | null} null when the output does not end in two whole numbers */
export function parseSpace(stdout) {
  const last = String(stdout).trim().split("\n").map((l) => l.trim()).slice(-2);
  if (last.length < 2 || last.some((n) => !/^\d+$/.test(n))) return null;
  return { usedKb: Number(last[0]), availKb: Number(last[1]) };
}
