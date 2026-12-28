// The walk over a tree a script made: any depth, any number of entries, and never a step outside the root, whatever is swapped while it goes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureTree, removeTree, STOP, TreeChanged, walkTree } from "./tree.mjs";

/** `count` folders one inside the other under `at`, each made from inside the one before (the whole path is far longer than the kernel takes), and five bytes at the bottom. */
const nest = (at, count) =>
  execFileSync(process.execPath, ["-e", 'const fs=require("fs");const[at,count]=process.argv.slice(1);process.chdir(at);for(let i=0;i<count;i++){fs.mkdirSync("d".repeat(20));process.chdir("d".repeat(20))}fs.writeFileSync("bottom","12345")', at, String(count)]);

/** A root to work on and, beside it, a folder that is nobody's to touch. */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "tree-"));
  const root = join(dir, "root");
  const outside = join(dir, "outside");
  mkdirSync(root);
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "kept"), "not theirs");
  writeFileSync(join(outside, "sub", "kept"), "not theirs either");
  t.after(() => {
    chmodSync(join(outside, "sub"), 0o700);
    execFileSync("rm", ["-rf", dir]);
  });
  chmodSync(join(outside, "sub"), 0o500);
  const untouched = () => {
    assert.equal(readFileSync(join(outside, "kept"), "utf8"), "not theirs");
    assert.equal(readFileSync(join(outside, "sub", "kept"), "utf8"), "not theirs either");
    assert.deepEqual(readdirSync(outside).sort(), ["kept", "sub"]);
    assert.equal(lstatSync(join(outside, "sub")).mode & 0o777, 0o500);
  };
  return { dir, root, outside, untouched };
}

test("a tree far deeper than a path can name is measured and removed, with its file at the bottom", async (t) => {
  const { root } = world(t);
  nest(root, 1500);
  writeFileSync(join(root, "top"), "123");
  assert.equal(await measureTree(root), 8);
  assert.equal(await measureTree(root, { strict: true }), 8);
  await removeTree(root);
  assert.equal(existsSync(root), false);
});

test("links to a folder outside, at every level, are removed as links and never followed", async (t) => {
  const { root, outside, untouched } = world(t);
  let at = root;
  for (let level = 0; level < 80; level += 1) {
    symlinkSync(outside, join(at, "out"));
    symlinkSync(join(outside, "kept"), join(at, "file"));
    at = join(at, "d");
    mkdirSync(at);
  }
  await removeTree(root);
  assert.equal(existsSync(root), false);
  untouched();
});

test("a root that is itself a link goes as a link, one that is not there is no error", async (t) => {
  const { dir, outside, untouched } = world(t);
  symlinkSync(outside, join(dir, "door"));
  assert.equal(await measureTree(join(dir, "door")), 0);
  await removeTree(join(dir, "door"));
  assert.equal(existsSync(join(dir, "door")), false);
  await removeTree(join(dir, "nothing"));
  untouched();
});

// A folder becomes a link to the outside between the moment it is listed and the moment it is entered, at a level held open and at one only `..` leads back from.
for (const depth of [0, 3, 70]) {
  for (const operation of ["remove", "walk"]) {
    test(`a folder swapped for a link to outside while the ${operation} goes, ${depth} levels down, is not gone into`, async (t) => {
      const { dir, root, outside, untouched } = world(t);
      const parent = join(root, ...Array(depth).fill("d"));
      mkdirSync(join(parent, "swapped"), { recursive: true });
      writeFileSync(join(parent, "swapped", "mine"), "x");
      let done = false;
      const swap = () => {
        if (done || !existsSync(join(parent, "swapped"))) return;
        done = true;
        renameSync(join(parent, "swapped"), join(dir, "moved"));
        symlinkSync(outside, join(parent, "swapped"));
      };
      const seen = [];
      await walkTree(root, {
        folder: ({ name }) => {
          if (name.toString() === "swapped") swap();
          return true;
        },
        file: ({ name }) => void seen.push(name.toString()),
      });
      assert.equal(done, true);
      assert.deepEqual(seen.filter((name) => name === "kept"), []);
      if (operation === "remove") await removeTree(root);
      untouched();
    });
  }
}

test("a tree removed while folders in it keep turning into links to outside takes nothing from outside", async (t) => {
  const { root, outside, untouched } = world(t);
  for (let i = 0; i < 300; i += 1) {
    mkdirSync(join(root, `f${i}`, "g", "h"), { recursive: true });
    writeFileSync(join(root, `f${i}`, "g", "h", "mine"), "x");
  }
  // Another process swaps them as fast as it can, for as long as there are some.
  const swapper = `const fs=require("fs"),p=require("path");const [root,out]=process.argv.slice(1);const end=Date.now()+4000;process.stdout.write("swapping");
    while(Date.now()<end){for(let i=0;i<300;i++){for(const at of [p.join(root,"f"+i,"g","h"),p.join(root,"f"+i,"g"),p.join(root,"f"+i)]){try{fs.renameSync(at,at+".was");fs.symlinkSync(out,at);fs.unlinkSync(at);fs.renameSync(at+".was",at)}catch{}}}if(!fs.existsSync(root))break}`;
  const child = spawn(process.execPath, ["-e", swapper, root, outside], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((done) => child.once("exit", done));
  await new Promise((done) => child.stdout.once("data", done));
  // What it made between two passes may be left the first time: the second, with it gone, leaves nothing.
  await removeTree(root).catch((error) => assert.match(error.code, /^(ENOTEMPTY|ENOTDIR|ENOENT|EISDIR)$/));
  await exited;
  await removeTree(root);
  assert.equal(existsSync(root), false);
  untouched();
});

test("more folders still to walk than are held in memory go through a file, and all are removed", async (t) => {
  const { root } = world(t);
  for (let i = 0; i < 60; i += 1) {
    mkdirSync(join(root, `f${i}`, "g"), { recursive: true });
    writeFileSync(join(root, `f${i}`, "g", "x"), "1");
    writeFileSync(join(root, `f${i}`, "y"), "22");
  }
  let bytes = 0;
  await walkTree(root, { memory: 3, file: ({ path }) => void (bytes += lstatSync(path).size) });
  assert.equal(bytes, 180);
  await removeTree(root);
  assert.equal(existsSync(root), false);
});

test("folders the script shut and names that are not UTF-8 are removed too", async (t) => {
  const { root } = world(t);
  mkdirSync(join(root, "shut", "in"), { recursive: true });
  writeFileSync(join(root, "shut", "in", "x"), "1");
  writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff, 0xfe])]), "1");
  mkdirSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xfd])]));
  writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xfd, 0x2f, 0x61])]), "1");
  chmodSync(join(root, "shut", "in"), 0o000);
  chmodSync(join(root, "shut"), 0o500);
  t.after(() => existsSync(join(root, "shut")) && chmodSync(join(root, "shut"), 0o700));
  assert.equal(await measureTree(root, { strict: true }), Infinity);
  await removeTree(root);
  assert.equal(existsSync(root), false);
});

test("a measure over its number of entries is Infinity, and a callback can end a walk", async (t) => {
  const { root } = world(t);
  for (const name of ["a", "b", "c"]) writeFileSync(join(root, name), "1");
  assert.equal(await measureTree(root, { maxEntries: 3 }), 3);
  assert.equal(await measureTree(root, { maxEntries: 2 }), Infinity);
  let seen = 0;
  await walkTree(root, { file: () => ((seen += 1), STOP) });
  assert.equal(seen, 1);
});

test("a folder moved away from under a walk that has let go of its parent ends it, never leads it elsewhere", async (t) => {
  const { dir, root, untouched } = world(t);
  const parent = join(root, ...Array(70).fill("d"));
  mkdirSync(join(parent, "moved", "in"), { recursive: true });
  await assert.rejects(
    walkTree(root, {
      folder: ({ name }) => {
        if (name.toString() === "in") renameSync(join(parent, "moved"), join(dir, "outside", "gone"));
        return true;
      },
    }),
    TreeChanged,
  );
  rmSync(join(dir, "outside", "gone"), { recursive: true });
  untouched();
});
