// The run tool against a real container engine and the real sandbox guard: the guard is started on a socket of the test's own, forwarding to the daemon, and the service talks to the guard
// exactly as it does in the installation. Needs the daemon's socket and the sandbox image (`VERA_TEST_SANDBOX_IMAGE`, else a `vera-sandbox` image already in the local Docker; CI builds
// `deploy/sandbox/Dockerfile`). Every container a test starts is labelled by the guard's own shape, and each test ends by asking the daemon for any that is left.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needs, needsProc } from "../../../deploy/test-sandbox/prerequisites.mjs";
import { sandboxPolicyFromTenant, serve } from "../../install/docker-guard.mjs";
import { dockerClient, sandboxRuntime } from "./docker-api.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createWorkspace } from "./workspace.mjs";

const DAEMON = "/var/run/docker.sock";
function localSandboxImage() {
  if (process.env.VERA_TEST_SANDBOX_IMAGE) return process.env.VERA_TEST_SANDBOX_IMAGE;
  for (const reference of ["*/*/vera-sandbox", "*/vera-sandbox", "vera-sandbox"]) {
    const r = spawnSync("docker", ["image", "ls", "--filter", `reference=${reference}`, "--format", "{{.ID}}"], { encoding: "utf8" });
    const id = r.status === 0 ? r.stdout.split("\n").find(Boolean) : null;
    if (id) return id;
  }
  return null;
}
const IMAGE = existsSync(DAEMON) ? localSandboxImage() : null;
const SKIP = needsProc() || needs("the container engine's socket and the sandbox image (VERA_TEST_SANDBOX_IMAGE, or a vera-sandbox image in the local Docker)", () => Boolean(IMAGE));

const JOBS = { cpus: 1, memoryMb: 2048, timeoutSeconds: 120, outputMb: 50, homeMb: 5120, concurrentPerPerson: 4, totalMemoryMb: 8192 };
const CHAT = { userId: "uA", voice: "chat" };
const MAIL = { userId: "uA", voice: "mail" };

// By this file's own tenant name: the files of a suite run side by side, and another file's run is not a leftover of this one's.
const leftovers = () => spawnSync("docker", ["ps", "-aq", "--filter", "label=com.vera.sandbox=true", "--filter", "name=vera-sandbox-t--"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);

/** A workspace, a guard on a socket of its own and a sandbox that reaches the daemon only through that guard. */
async function rig(jobs = JOBS, timing = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-docker-")));
  const data = join(dir, "data");
  const workspace = createWorkspace({ dir: data });
  const policy = sandboxPolicyFromTenant({ id: "t", workspace: { jobs } }, { image: IMAGE, workspaceRoot: realpathSync(data) });
  const socket = join(dir, "guard.sock");
  const refusals = [];
  const guard = serve({ policy, socket, upstream: DAEMON, log: (line) => (String(line).includes("refused") ? refusals.push(line) : undefined) });
  await new Promise((resolve) => (guard.listening ? resolve() : guard.once("listening", resolve)));
  const sandbox = createSandbox({ workspace, runs: sandboxRuntime(dockerClient({ socketPath: socket })), tenantId: "t", image: IMAGE, hostRoot: realpathSync(data), jobs, ...timing });
  const files = (caller) => join(data, "people", `u-${caller.userId}`, "files", caller.voice);
  /** A file the service writes is the service's own (mode 0600, uid of the test); the container is uid 1000, which on a machine where the test runs as another user may not touch it. */
  const put = async (caller, path, content) => {
    const out = await workspace.write(caller, { path, content });
    assert.equal(out.ok, true, out.error);
    chmodSync(join(files(caller), path), 0o666);
  };
  const stop = async () => {
    // What the container made belongs to uid 1000 and a test run as another user cannot remove it: the container opens it up first, as the owner of it.
    if (process.getuid() !== 1000) {
      for (const caller of [CHAT, MAIL, { userId: "uB", voice: "chat" }]) {
        if (existsSync(files(caller))) await sandbox.run(caller, { runtime: "shell", code: "chmod -R a+rwX /work /home/sandbox 2>/dev/null; true" }).catch(() => {});
      }
    }
    guard.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, workspace, sandbox, files, put, refusals, stop };
}

describe("a run in a real container, through the real guard", { skip: SKIP }, () => {
  let r;
  let umask;
  before(async () => {
    // The container's user is the service's, uid 1000; a test run as another uid (a CI runner's 1001) lets it write the directories the test makes.
    umask = process.umask(0);
    r = await rig();
  });
  after(async () => {
    await r?.stop();
    process.umask(umask);
  });

  const run = async (caller, runtime, code, extra = {}) => {
    const out = await r.sandbox.run(caller, { runtime, code, ...extra });
    assert.equal(out.ok, true, out.error);
    assert.deepEqual(leftovers(), [], "no container is left after a call");
    assert.deepEqual(r.refusals, [], "the guard refused nothing the service asked");
    return out;
  };

  test("a script writes a file into the voice's folder, as the person's own user, and the file tools see it", async () => {
    const out = await run(CHAT, "python", "import os\nos.makedirs('report')\nopen('report/out.csv','w').write('a,b\\n1,2\\n')\nprint('wrote', os.getcwd(), os.getuid())\n");
    assert.equal(out.exitCode, 0);
    assert.equal(out.stdout.trim(), "wrote /work 1000");
    assert.deepEqual(out.files.created, ["report/", "report/out.csv"]);
    assert.equal(readFileSync(join(r.files(CHAT), "report", "out.csv"), "utf8"), "a,b\n1,2\n");
    assert.equal((await r.workspace.read(CHAT, { path: "report/out.csv" })).content, "a,b\n1,2\n");
    assert.equal((await r.workspace.usage(CHAT)).usedBytes, 8);
  });

  test("the document libraries are in the image: a chart is saved as a PNG and a workbook carries a native chart, with no network", async () => {
    const code = [
      "import docx, matplotlib, pdfplumber, pypdf, xlrd, xlsxwriter, PIL, os",
      "assert matplotlib.get_backend().lower() == 'agg', matplotlib.get_backend()",
      "import matplotlib.pyplot as plt",
      "plt.plot([1, 2, 3], [3, 1, 2]); plt.savefig('chart.png', dpi=100)",
      "wb = xlsxwriter.Workbook('book.xlsx'); ws = wb.add_worksheet(); ws.write_column('A1', [3, 1, 2])",
      "chart = wb.add_chart({'type': 'column'}); chart.add_series({'values': '=Sheet1!$A$1:$A$3'}); ws.insert_chart('C1', chart); wb.close()",
      "print(PIL.Image.open('chart.png').format, os.environ['MPLCONFIGDIR'])",
    ].join("\n");
    const out = await run(CHAT, "python", code);
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /^PNG \/home\/sandbox\/\.cache\/matplotlib/);
    assert.equal(readFileSync(join(r.files(CHAT), "chart.png")).subarray(1, 4).toString(), "PNG");
    const zip = await run(CHAT, "shell", "unzip -l book.xlsx | grep -c 'xl/charts/chart1.xml'");
    assert.equal(zip.stdout.trim(), "1");
  });

  test("the OCR skill's own script turns a two-page Italian scan into text, page by page, and leaves a copy whose text can be read", async () => {
    const scan = [
      "from PIL import Image, ImageDraw, ImageFont, ImageOps",
      "import os",
      "font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 30)",
      "def page(text):",
      "    image = Image.new('L', (1240, 1754), 255)",
      "    ImageDraw.Draw(image).multiline_text((120, 200), text, font=font, fill=20, spacing=18)",
      "    return image.rotate(1.2, fillcolor=255)",
      "os.makedirs('docs', exist_ok=True)",
      "one, two = page('Il canone mensile è di 1.250,00 euro\\nperché così è stato deliberato.'), page('Allegato B: elenco dei beni\\nImporto totale: 4.380,50 euro')",
      "one.save('docs/name.pdf', save_all=True, append_images=[two], resolution=150)",
    ].join("\n");
    assert.equal((await run(MAIL, "python", scan)).exitCode, 0);
    const skill = readFileSync(new URL("../../../skills/head/reading-a-scan-with-ocr/SKILL.md", import.meta.url), "utf8");
    const script = /```python\n([\s\S]*?)```/.exec(skill)[1];
    const range = (first, last) => run(MAIL, "python", script.replace('"ita+eng", 1, 30', `"ita+eng", ${first}, ${last}`));
    const one = await range(1, 1);
    assert.equal(one.exitCode, 0, one.stdout + one.stderr);
    assert.match(one.stdout, /^--- page 1 ---\nIl canone mensile è di 1\.250,00 euro\nperché così è stato deliberato\.$/m);
    assert.match(one.stdout, /^tesseract, ita\+eng: pages 1-1 of 2, 1 with text so far, copy in docs\/name-text\.pdf$/m);
    const two = await range(2, 30);
    assert.equal(two.exitCode, 0, two.stdout + two.stderr);
    assert.match(two.stdout, /^--- page 2 ---[\s\S]*Importo totale: 4\.380,50 euro/);
    assert.match(two.stdout, /pages 2-2 of 2, 2 with text so far/, "the second range keeps the first one's text");
  });

  test("an exit code and the end of a long output come back bounded", async () => {
    const failed = await run(CHAT, "shell", "echo problem >&2; exit 3");
    assert.deepEqual([failed.exitCode, failed.stderr.trim()], [3, "problem"]);
    const loud = await run(CHAT, "python", "import sys\nsys.stdout.write('x' * 300000 + 'END')");
    assert.equal(loud.stdoutBytes, 300003);
    assert.equal(loud.stdout.length, 64 * 1024);
    assert.equal(loud.stdout.endsWith("END"), true, "what is kept is the end");
    assert.equal(loud.outputTruncated, true);
  });

  test("a run past its time is stopped and removed, and says so", async () => {
    const started = Date.now();
    const out = await run(CHAT, "shell", "echo before; sleep 600", { timeoutSeconds: 2 });
    assert.equal(out.timedOut, true);
    assert.equal(out.exitCode, 137);
    assert.match(out.stdout, /before/);
    assert.ok(Date.now() - started < 30_000, "it did not wait for the sleep");
  });

  test("a package a run installs is found by the next call of that voice, and by no other voice or person", async () => {
    const wheel = [
      "import zipfile",
      "with zipfile.ZipFile('vera_probe-1.0-py3-none-any.whl', 'w') as z:",
      "    z.writestr('vera_probe/__init__.py', 'VALUE = 42\\n')",
      "    z.writestr('vera_probe-1.0.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: vera-probe\\nVersion: 1.0\\n')",
      "    z.writestr('vera_probe-1.0.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
      "    z.writestr('vera_probe-1.0.dist-info/RECORD', '')",
    ].join("\n");
    const install = await run(CHAT, "shell", `python3 -c "${wheel.replaceAll('"', '\\"')}" && pip install --no-index --no-deps ./vera_probe-1.0-py3-none-any.whl 2>&1 | tail -3`);
    assert.equal(install.exitCode, 0, install.stdout + install.stderr);
    const found = await run(CHAT, "python", "import vera_probe\nprint(vera_probe.VALUE)");
    assert.equal(found.stdout.trim(), "42", found.stderr);
    for (const other of [MAIL, { userId: "uB", voice: "chat" }]) {
      const missing = await run(other, "python", "import importlib.util\nprint(importlib.util.find_spec('vera_probe'))");
      assert.equal(missing.stdout.trim(), "None", `${other.userId}/${other.voice}`);
    }

    const pack = await run(CHAT, "shell", "mkdir probe && cd probe && echo '{\"name\":\"vera-node-probe\",\"version\":\"1.0.0\",\"main\":\"index.js\"}' > package.json && echo 'module.exports = 7' > index.js && npm pack --silent && cd .. && npm install -g --offline ./probe/vera-node-probe-1.0.0.tgz 2>&1 | tail -2");
    assert.equal(pack.exitCode, 0, pack.stdout + pack.stderr);
    const node = await run(CHAT, "node", "console.log(require('vera-node-probe'))");
    assert.equal(node.stdout.trim(), "7", node.stderr);
  });

  test("a server the call starts answers during the call and is gone when it ends", async () => {
    const out = await run(CHAT, "shell", "python3 -m http.server 8765 --bind 127.0.0.1 >/dev/null 2>&1 &\nsleep 2\ncurl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:8765/");
    assert.equal(out.stdout.trim(), "200");
    assert.deepEqual(leftovers(), []);
  });

  test("a file the code deletes comes back from the trash, and so does a file it overwrote", async () => {
    await r.put(CHAT, "letters/a.txt", "dear A");
    await r.put(CHAT, "b.txt", "dear B");
    const out = await run(CHAT, "python", "import os, shutil\nshutil.rmtree('letters')\nopen('b.txt','w').write('changed')\n");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.deepEqual([out.files.deleted, out.files.modified], [["letters/"], ["b.txt"]]);
    const items = (await r.workspace.trash(CHAT)).items;
    assert.deepEqual(items.map((x) => x.path).sort(), ["b.txt", "letters"]);
    assert.equal(existsSync(join(r.files(CHAT), "letters")), false);
    assert.equal((await r.workspace.restore(CHAT, { id: items.find((x) => x.path === "letters").id })).ok, true);
    assert.equal(readFileSync(join(r.files(CHAT), "letters", "a.txt"), "utf8"), "dear A");
    await r.workspace.delete(CHAT, { path: "b.txt" });
    assert.equal((await r.workspace.restore(CHAT, { id: items.find((x) => x.path === "b.txt").id })).ok, true);
    assert.equal(readFileSync(join(r.files(CHAT), "b.txt"), "utf8"), "dear B");
  });

  test("a run sees its own voice's folder and home only, has no network, and cannot write outside them", async () => {
    await r.workspace.write(MAIL, { path: "secret.txt", content: "mail's" });
    await r.workspace.write({ userId: "uB", voice: "chat" }, { path: "secret.txt", content: "bob's" });
    const out = await run(CHAT, "shell", [
      "ls /work | grep -c secret; true",
      "find / -xdev -name secret.txt 2>/dev/null | wc -l",
      "touch /etc/probe 2>/dev/null && echo wrote-etc || echo etc-readonly",
      "curl -sS --max-time 5 https://example.com >/dev/null 2>&1 && echo online || echo offline",
      "ls /run /var/run 2>/dev/null | grep -c docker; true",
      "echo $HOME",
    ].join("\n"));
    assert.deepEqual(out.stdout.trim().split("\n"), ["0", "0", "etc-readonly", "offline", "0", "/home/sandbox"]);
    const home = await run(MAIL, "shell", "ls -A /home/sandbox | head -5");
    assert.doesNotMatch(home.stdout, /vera_probe|\.local\/pypkgs/, "another voice's home holds nothing of the first's");
    assert.equal(statSync(join(r.files(CHAT), "..", "..", "..", "..", "..", "data")).isDirectory(), true);
  });
});

describe("a run past its memory is stopped by the daemon", { skip: SKIP }, () => {
  test("the cap of the tenant's workspace.jobs holds", async () => {
    const umask = process.umask(0);
    const small = await rig({ ...JOBS, memoryMb: 256 });
    try {
      const out = await small.sandbox.run(CHAT, { runtime: "python", code: "x = bytearray(600 * 1024 * 1024)\nfor i in range(0, len(x), 4096):\n    x[i] = 1\nprint('survived')" });
      assert.equal(out.ok, true, out.error);
      assert.equal(out.exitCode, 137);
      assert.match(out.hint, /memory limit of 256 MiB/);
      assert.doesNotMatch(out.stdout, /survived/);
      assert.deepEqual(leftovers(), []);
    } finally {
      await small.stop();
      process.umask(umask);
    }
  });
});

describe("a run that fills the disk", { skip: SKIP }, () => {
  test("is killed once the home passes its limit, with the reason, and leaves no container", async () => {
    const umask = process.umask(0);
    const small = await rig({ ...JOBS, homeMb: 5 }, { watchMs: 300 });
    try {
      const started = Date.now();
      const out = await small.sandbox.run(CHAT, { runtime: "shell", code: "i=0; while true; do head -c 2000000 /dev/zero > ~/fill-$i; i=$((i+1)); sleep 0.1; done", timeoutSeconds: 100 });
      assert.equal(out.ok, true, out.error);
      assert.match(out.stoppedBecause, /home passed its 5 MiB limit/);
      assert.equal(out.exitCode, 137);
      assert.ok(Date.now() - started < 30_000, "stopped by the watchdog, not by the time limit");
      assert.deepEqual(leftovers(), []);
    } finally {
      await small.stop();
      process.umask(umask);
    }
  });
});
