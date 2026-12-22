import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embeddingIsLocal, markEmbeddingLocal, seedArgs, verifyEmbeddingModel, EMBEDDING_FILES, EMBEDDING_REVISION } from "./embedding-model.mjs";
import { EMBEDDINGS } from "./hindsight-compose.mjs";

const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "model-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a directory of model files passes only when every file is there with its checksum", () => withDir(async (dir) => {
  mkdirSync(join(dir, "onnx"), { recursive: true });
  writeFileSync(join(dir, "config.json"), "{}");
  writeFileSync(join(dir, "onnx/model.onnx"), "weights");
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const files = [[sha("{}"), "config.json"], [sha("weights"), "onnx/model.onnx"]];
  await verifyEmbeddingModel(dir, files);
  writeFileSync(join(dir, "onnx/model.onnx"), "tampered");
  rmSync(join(dir, "config.json"));
  await assert.rejects(verifyEmbeddingModel(dir, files), /config\.json is missing, onnx\/model\.onnx has another checksum/);
}));

test("every pinned file is copied into the cache layout Hindsight reads, with no network", () => {
  assert.ok(EMBEDDING_FILES.some(([, name]) => name === EMBEDDINGS.file), "the pinned list holds the file Hindsight is told to run");
  const args = seedArgs({ volume: "vera_hindsight-data", dir: "/media/e5" });
  assert.deepEqual(args.slice(0, 4), ["run", "--rm", "--network", "none"]);
  assert.ok(args.includes("vera_hindsight-data:/home/hindsight/.pg0") && args.includes("/media/e5:/model:ro"));
  const script = args.at(-1);
  for (const [, name] of EMBEDDING_FILES) assert.ok(script.includes(`cp '/model/${name}' '/home/hindsight/.pg0/huggingface/hub/models--intfloat--multilingual-e5-small/snapshots/${EMBEDDING_REVISION}/${name}'`), name);
  assert.ok(script.includes(`printf %s ${EMBEDDING_REVISION} >`), "refs/main names the revision, or the library does not find the snapshot");
});

test("the marker is read back from the state directory", () => withDir(async (dir) => {
  assert.equal(embeddingIsLocal(dir), false);
  markEmbeddingLocal(dir);
  assert.equal(embeddingIsLocal(dir), true);
}));
