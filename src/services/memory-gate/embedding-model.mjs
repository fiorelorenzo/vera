// Hindsight's embedding model brought from local files, for a host that cannot reach huggingface.co (`veractl install --embedding-model <dir>`, docs/self-host/install.md).
//
// The files are checked against the checksums below, then copied into the Hugging Face cache of Hindsight's data volume (`HF_HOME`), where Hindsight's own download would
// have put them; a marker in the state directory makes every render set `HF_HUB_OFFLINE`, so that Hindsight reads that cache and asks no network. Without it
// Hindsight does not start with outbound blocked, cache or not. The model and its identity (`EMBEDDINGS`) are the same as a downloaded one, so nothing is re-embedded.
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { readJson, updatePaths, writeJson } from "../../install/update/state.mjs";
import { EMBEDDINGS, HF_HOME, HINDSIGHT_IMAGE } from "./hindsight-compose.mjs";

/** The revision of the model's repository the files below are of. */
export const EMBEDDING_REVISION = "614241f622f53c4eeff9890bdc4f31cfecc418b3";

/** What Hindsight reads of the model: the SHA-256 each file has at `EMBEDDING_REVISION`, then its path in the repository. */
export const EMBEDDING_FILES = Object.freeze([
  ["69137736cab8b8903a07fe8afaafdda25aac55415a12a55d1bffa9f581abf959", "config.json"],
  ["0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39", "tokenizer.json"],
  ["a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b", "tokenizer_config.json"],
  ["d05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7", "special_tokens_map.json"],
  ["cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865", "sentencepiece.bpe.model"],
  ["dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88", EMBEDDINGS.file],
]);

const sha256 = async (path) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};

/** Throws, naming every file of `dir` that is missing or is not the pinned one. */
export async function verifyEmbeddingModel(dir, files = EMBEDDING_FILES) {
  const wrong = [];
  for (const [expected, name] of files) {
    const path = join(dir, name);
    if (!existsSync(path)) wrong.push(`${name} is missing`);
    else if ((await sha256(path)) !== expected) wrong.push(`${name} has another checksum`);
  }
  if (wrong.length) throw new Error(`--embedding-model ${dir}: ${wrong.join(", ")}. It takes the files of ${EMBEDDINGS.modelId} at revision ${EMBEDDING_REVISION} (docs/self-host/install.md, "A host with no internet")`);
}

/**
 * `docker run` arguments that copy the model from `dir` (a directory of the host) into the Hugging Face cache of `volume`: no network, the service's own user.
 * @param {{ volume: string, dir: string }} args
 */
export function seedArgs({ volume, dir }) {
  const repo = `${HF_HOME}/hub/models--${EMBEDDINGS.modelId.replace("/", "--")}`;
  const snapshot = `${repo}/snapshots/${EMBEDDING_REVISION}`;
  const script = [
    "set -eu",
    ...EMBEDDING_FILES.map(([, name]) => `mkdir -p "$(dirname '${snapshot}/${name}')" && cp '/model/${name}' '${snapshot}/${name}'`),
    `mkdir -p '${repo}/refs' && printf %s ${EMBEDDING_REVISION} > '${repo}/refs/main'`,
  ].join("\n");
  return [
    "run", "--rm", "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "-v", `${volume}:${HF_HOME.slice(0, HF_HOME.lastIndexOf("/"))}`, "-v", `${dir}:/model:ro`, "--entrypoint", "sh", HINDSIGHT_IMAGE, "-c", script,
  ];
}

/** Whether this installation's model came from local files. */
export const embeddingIsLocal = (stateDir) => readJson(updatePaths(stateDir).embeddingLocal) !== null;

export const markEmbeddingLocal = (stateDir) => writeJson(updatePaths(stateDir).embeddingLocal, { revision: EMBEDDING_REVISION });
