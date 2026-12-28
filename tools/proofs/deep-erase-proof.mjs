// Erasing a person whose scripts left 5,000 nested folders and 500,000 entries, by the workspace service's own door in a container held to 512 MB, with its time
// and memory peak printed and another person's file tools answering meanwhile. A second person's folder holds a mount of a folder outside: the erasure must not go
// into it. Links to a folder outside are left at every level of the nest and among the files. Run it anywhere Docker runs:
// `node tools/proofs/deep-erase-proof.mjs <node image> [entries]`.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ADA = "a".repeat(24);
const BOB = "b".repeat(24);
const CARO = "c".repeat(24);
const NESTED = 5000;
const PORT = 8397;
const NEST = "nested-folder-of-a-script";
const OWNER = { id: "t", access: { owner: "owner@example.com", ownerUserId: "d".repeat(24) } };

/** The process at its largest; the container's own figure beside it counts the file cache and the kernel's memory of the files too, which it takes back when it needs them. */
const peak = () => `${Math.round(process.resourceUsage().maxRSS / 1024)} MB of the process (${Math.round(Number(readFileSync("/sys/fs/cgroup/memory.peak", "utf8")) / 1024 / 1024)} MB of the container)`;

/**
 * In the container: the service's erasure door as `server.mjs` mounts it, `/files` (what the person's own voice can still do about its nest), `/other` (another
 * person's file tools), `/profile` and `/peak`.
 */
async function service(dir) {
  const { createErasureRoute } = await import("../../src/erasure/route.mjs");
  const { testIdentity } = await import("../../src/secrets/identity.fixture.mjs");
  const { readServiceIdentityKey } = await import("../../src/secrets/identity-service.mjs");
  const { signIdentity, IDENTITY_HEADER } = await import("../../src/secrets/identity.mjs");
  const { createWorkspace } = await import("../../src/services/workspace/workspace.mjs");
  const { eraseWorkspacePerson, workspaceRemaining } = await import("../../src/services/workspace/erase.mjs");
  const workspace = createWorkspace({ dir });
  const keys = testIdentity("t");
  const deps = { workspace, sandbox: null, egress: null };
  const route = createErasureRoute({ tenant: () => OWNER, key: () => readServiceIdentityKey("t"), secret: () => "k".repeat(64), erase: (person) => eraseWorkspacePerson(deps, person), remaining: (person) => workspaceRemaining(deps, person), log: (line) => process.stderr.write(`${JSON.stringify(line)}\n`) });
  const bob = { userId: BOB, voice: "vera" };
  createServer(async (req, res) => {
    if (await route(req, res)) return;
    if (req.url === "/peak") return res.end(peak());
    if (req.url === "/files") {
      const ada = { userId: ADA, voice: "vera" };
      const before = await workspace.usage(ada);
      const deleted = await workspace.delete(ada, { path: NEST });
      const started = Date.now();
      const after = await workspace.usage(ada);
      return res.end(JSON.stringify({ before, deleted, after, ms: Date.now() - started }));
    }
    if (req.url === "/profile") return res.end(readFileSync("/proc/self/attr/current", "utf8").trim());
    if (req.url === "/other") {
      const written = await workspace.write(bob, { path: "note.txt", content: "still here" });
      const read = await workspace.read(bob, { path: "note.txt" });
      return res.end(written.ok && read.content === "still here" ? "ok" : JSON.stringify([written, read]));
    }
    const [userId, email] = req.url === "/as/caro" ? [CARO, "caro@example.com"] : [ADA, "ada@example.com"];
    res.end(JSON.stringify({ [IDENTITY_HEADER]: signIdentity({ uid: userId, email, aud: "erasure" }, keys.head) }));
  }).listen(PORT, "127.0.0.1", () => process.stdout.write("listening\n"));
}

/**
 * Makes `entries` entries under a person's folder: a nest of `NESTED` folders (deeper than any path, each with a link out), one flat folder holding half of the files,
 * which is the worst there is for memory, and the rest in folders of a hundred, in the voice's files and its home.
 */
function fill(person, outside, entries) {
  const files = join(person, "files", "vera");
  const home = join(person, "home", "vera");
  mkdirSync(files, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync(process.execPath, [
    "-e",
    'const fs=require("fs");const[at,n,out]=process.argv.slice(1);process.chdir(at);const name=process.argv[4];for(let i=0;i<n;i++){fs.mkdirSync(name);process.chdir(name);fs.symlinkSync(out,"out")}fs.writeFileSync("bottom","12345")',
    files,
    String(NESTED),
    outside,
    NEST,
  ]);
  // The nest is `NESTED` folders, as many links and a file.
  let left = entries - 2 * NESTED - 1;
  const flat = join(files, "flat");
  mkdirSync(flat);
  left -= 1;
  for (let i = 0, half = Math.floor(left / 2); i < half; i += 1, left -= 1) writeFileSync(join(flat, `f${i}`), "");
  for (let group = 0; left > 0; group += 1) {
    const at = join(group % 2 ? files : home, `group${group}`);
    mkdirSync(at);
    left -= 1;
    if (left > 0) {
      symlinkSync(outside, join(at, "out"));
      left -= 1;
    }
    for (let i = 0; i < 98 && left > 0; i += 1, left -= 1) writeFileSync(join(at, `f${i}`), "");
  }
}

async function drive(image, entries) {
  const temp = mkdtempSync(join(tmpdir(), "deep-erase-proof-"));
  const data = join(temp, "ws");
  const outside = join(temp, "outside");
  const mounted = join(temp, "mounted");
  const kept = (folder) => {
    if (readFileSync(join(folder, "kept"), "utf8") !== "not theirs" || readdirSync(folder).length !== 1) throw new Error(`${folder} was touched`);
  };
  let child = null;
  try {
    for (const folder of [outside, mounted]) {
      mkdirSync(folder);
      writeFileSync(join(folder, "kept"), "not theirs");
    }
    const ada = join(data, "people", `u-${ADA}`);
    let started = Date.now();
    fill(ada, outside, entries);
    process.stdout.write(`made ${entries} entries, ${NESTED} of them folders one inside the other, in ${Math.round((Date.now() - started) / 1000)} s\n`);
    const caro = join(data, "people", `u-${CARO}`, "files", "vera");
    mkdirSync(join(caro, "mount"), { recursive: true });
    writeFileSync(join(caro, "own"), "x");

    const user = `${process.getuid()}:${process.getgid()}`;
    child = spawn(
      "docker",
      ["run", "--rm", "--name", "deep-erase-proof", "--network", "host", "--memory", "512m", "--memory-swap", "512m", "--user", user, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "-v", `${ROOT}:${ROOT}:ro`, "-v", `${temp}:${temp}`, "-v", `${mounted}:${join(caro, "mount")}`, "-e", `HOME=${temp}`, "-e", `TMPDIR=${temp}`, "--entrypoint", "node", image, fileURLToPath(import.meta.url), "service", data],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise((done, fail) => (child.stdout.once("data", done), child.once("exit", (code) => fail(new Error(`the service did not start (${code})`)))));
    const at = `http://127.0.0.1:${PORT}`;
    const erase = async (who) => {
      const headers = await (await fetch(`${at}/as/${who}`)).json();
      const answer = await fetch(`${at}/erase`, { method: "POST", headers });
      return { status: answer.status, ...(await answer.json()) };
    };

    // The profile is what names every file by its whole path: without one the deepest part of the proof is not the installation's case.
    const profile = await (await fetch(`${at}/profile`)).text();
    process.stdout.write(`the service runs under the profile ${profile}\n`);
    const { before, deleted, after, ms } = await (await fetch(`${at}/files`)).json();
    if (profile !== "unconfined" && before.usedBytes !== before.quotaBytes) throw new Error(`what cannot be counted was taken for room to spare: ${JSON.stringify(before)}`);
    if (!deleted.ok || after.usedBytes >= after.quotaBytes) throw new Error(`the outermost folder could not be deleted: ${JSON.stringify({ deleted, after })}`);
    process.stdout.write(`with the nest the quota shows ${before.usedBytes} of ${before.quotaBytes}; its outermost folder is deleted to the trash, and the rest is counted in ${ms} ms\n`);
    started = Date.now();
    let done = false;
    const waits = [];
    const others = (async () => {
      while (!done) {
        const asked = Date.now();
        const said = await (await fetch(`${at}/other`)).text();
        if (said !== "ok") throw new Error(`another person's file tools: ${said}`);
        waits.push(Date.now() - asked);
        await new Promise((next) => setTimeout(next, 100));
      }
    })();
    const erased = await erase("ada").finally(() => (done = true));
    await others;
    const seconds = Math.round((Date.now() - started) / 1000);
    if (erased.results?.files?.state !== "done" || readdirSync(join(data, "people")).includes(`u-${ADA}`)) throw new Error(`not erased: ${JSON.stringify(erased)}`);
    kept(outside);
    waits.sort((a, b) => a - b);
    process.stdout.write(`erased in ${seconds} s; memory peak ${await (await fetch(`${at}/peak`)).text()}\n`);
    process.stdout.write(`another person's write and read meanwhile: ${waits.length} times, median ${waits[waits.length >> 1]} ms, longest ${waits.at(-1)} ms\n`);

    const held = await erase("caro");
    kept(mounted);
    const left = execFileSync("find", [join(data, "people", `u-${CARO}`), "-name", "own"], { encoding: "utf8" });
    if (held.results?.files?.state === "done" || left !== "") throw new Error(`a mount was not left alone: ${JSON.stringify(held)} ${left}`);
    process.stdout.write("a mount in a person's folder: not gone into, their own files removed, the erasure says not done\n");
  } finally {
    if (child) {
      try {
        execFileSync("docker", ["rm", "-f", "deep-erase-proof"], { stdio: "ignore" });
      } catch {
        // Gone already.
      }
    }
    // What a failed run left may be deeper than a path: the walk that is being proved, or `rm`, which also goes folder by folder.
    execFileSync("rm", ["-rf", temp]);
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "service") await service(...rest);
else await drive(mode, Number(rest[0] ?? 500_000));
