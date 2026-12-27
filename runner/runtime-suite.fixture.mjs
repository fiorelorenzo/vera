// What every adapter of the runtime interface (`runtime.mjs`) has to do, whatever runs underneath: run once against a fake of its engine and,
// where one is named, against a real one. A test file calls `conformance` with `setup(defer)`, which makes a harness of its adapter and
// hands `defer` what takes it down (run last first):
//
//   runtime                the adapter
//   spec(program)          a spec it runs, with no way out asked: "exit" prints `out` and ends with 3, "sleep" runs until stopped, "echo"
//                          reads one line, prints `got <line>` and ends with 3; a service ignores it. One that is called answers
//                          `GET /health` with 200 once it is ready
//   instances()            what the engine holds of this harness's, running or not
//   running(handle)        whether it runs
//   closed(handle)         whether nothing outside is reached from it
//   limits(handle)         `{ memory, pids }` as the engine was told
//   answers(handle)        an adapter with ports: whether it answers on the loopback port
//   disk(spec)             an adapter with disks: its record of a disk, null when gone
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, test } from "node:test";

const collect = (child, input) =>
  new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });

export function conformance(title, setup, { skip = false, timeout = 180_000 } = {}) {
  describe(title, { skip, timeout }, () => {
    /** A harness whose takedown, what the test made included, runs last first once the test ends. */
    async function open(t) {
      const takedown = [];
      t.after(async () => {
        while (takedown.length) await takedown.pop()();
      });
      const defer = (step) => takedown.push(step);
      return { ...(await setup(defer)), defer };
    }
    /** Creates `program` and has it running, whichever way this adapter runs things; its handle and, attached, its process. */
    async function running(h, program = "sleep") {
      const handle = await h.runtime.create(h.spec(program));
      h.defer(() => h.runtime.destroy(handle));
      if (h.runtime.can.attach) {
        const { command, args, env, cwd } = h.runtime.attach(handle);
        const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
        return { handle, done: collect(child, "hello\n") };
      }
      await h.runtime.start(handle);
      return { handle };
    }
    const until = async (condition) => {
      const deadline = Date.now() + 60_000;
      while (!(await condition())) {
        assert.ok(Date.now() < deadline, "timed out");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    test("a spec that is nobody's, or asks for what the adapter does not do, is refused and nothing is made", async (t) => {
      const h = await open(t);
      const spec = h.spec("exit");
      const refused = [
        { ...spec, owner: undefined },
        { ...spec, owner: { ...spec.owner, tenant: "" } },
        { ...spec, owner: { tenant: spec.owner.tenant, use: spec.owner.use } },
        { ...spec, owner: { ...spec.owner, use: "anything" } },
        { ...spec, outbound: { vpn: true } },
        { ...spec, outbound: {} },
        ...(h.runtime.can.port ? [] : [{ ...spec, port: { host: 1, inside: 1 } }]),
      ];
      for (const bad of refused) await assert.rejects(async () => h.runtime.create(bad), /belongs to|no way out|no port/);
      assert.deepEqual(await h.instances(), []);
    });

    test("what the adapter would drop is refused: a field, a limit or a secret it does not take", async (t) => {
      const h = await open(t);
      const spec = h.spec("exit");
      const { takes, limits, secrets } = h.runtime.can;
      const fields = ["name", "command", "env", "cwd", "stdin", "nested", "offline", "mounts", "disks", "gpu"].filter((field) => !takes.includes(field));
      const refused = [
        ...fields.map((field) => ({ ...spec, [field]: true })),
        ...["cpus", "output", "gpus"].filter((limit) => !limits.includes(limit)).map((limit) => ({ ...spec, limits: { ...spec.limits, [limit]: 1 } })),
        ...(secrets ? [{ ...spec, secrets: { ...spec.secrets, ANOTHER: "x" } }] : []),
      ];
      for (const bad of refused) await assert.rejects(async () => h.runtime.create(bad), /takes no/);
      assert.deepEqual(await h.instances(), []);
    });

    test("with no way out asked nothing outside is reached, and the limits are the engine's", async (t) => {
      const h = await open(t);
      const { handle } = await running(h);
      await until(() => h.running(handle));
      assert.equal(await h.closed(handle), true);
      assert.deepEqual(await h.limits(handle), { memory: h.spec("sleep").limits.memory, pids: h.spec("sleep").limits.pids });
    });

    test("destroying leaves nothing, and destroying again is no error", async (t) => {
      const h = await open(t);
      const { handle } = await running(h);
      await until(() => h.running(handle));
      // A sweep lists every instance of the use, other callers' on the same engine included: only this one's place in it is asked.
      if (h.runtime.can.sweep) assert.ok((await h.runtime.list()).includes(handle));
      await h.runtime.destroy(handle);
      await h.runtime.destroy(handle);
      assert.deepEqual(await h.instances(), []);
      if (h.runtime.can.sweep) assert.ok(!(await h.runtime.list()).includes(handle));
    });

    test("a program runs to its end and its exit code and output are the caller's", async (t) => {
      const h = await open(t);
      const { job, attach } = h.runtime.can;
      if (!job && !attach) return t.skip("this adapter's instances stay up");
      const { handle, done } = await running(h, attach ? "echo" : "exit");
      if (attach) assert.deepEqual(await done, { code: 3, stdout: "got hello\n" });
      else {
        assert.equal(await h.runtime.wait(handle), 3);
        const { stdout, stdoutBytes } = await h.runtime.output(handle, { tailBytes: 1024 });
        assert.deepEqual([stdout.toString("utf8"), stdoutBytes], ["out\n", 4]);
      }
    });

    test("a running program is stopped from outside", async (t) => {
      const h = await open(t);
      if (!h.runtime.can.job) return t.skip("stopping is destroying here");
      const { handle } = await running(h);
      await until(() => h.running(handle));
      const ended = h.runtime.wait(handle);
      await h.runtime.kill(handle);
      assert.notEqual(await ended, 0);
      assert.equal(await h.running(handle), false);
    });

    test("one that is called answers its caller, and nobody once it is destroyed", async (t) => {
      const h = await open(t);
      if (!h.runtime.can.call) return t.skip("nothing here is called");
      const { handle } = await running(h);
      const health = () =>
        h.runtime.call(handle, { method: "GET", path: "/health", signal: AbortSignal.timeout(2000) }).then(
          (answer) => (answer.resume(), answer.statusCode),
          () => null,
        );
      await until(async () => (await health()) === 200);
      await h.runtime.destroy(handle);
      assert.equal(await health(), null);
    });

    test("a file put in is read out, never over another, and nothing but a plain file of the size asked is", async (t) => {
      const h = await open(t);
      if (!h.runtime.can.files) return t.skip("this adapter moves no file");
      const handle = await h.runtime.create(h.spec("sleep"));
      h.defer(() => h.runtime.destroy(handle));
      await h.runtime.put(handle, "note.txt", Buffer.from("hello"));
      assert.deepEqual(await h.runtime.read(handle, "note.txt"), Buffer.from("hello"));
      for (const name of ["other.txt", "../documents/note.txt", "/etc/hostname", "."]) assert.equal(await h.runtime.read(handle, name), null, name);
      assert.equal(await h.runtime.read(handle, "note.txt", { maxBytes: 4 }), null);
      await assert.rejects(h.runtime.put(handle, "note.txt", Buffer.from("again")));
      await assert.rejects(h.runtime.put(handle, "../note.txt", Buffer.from("out")));
      assert.ok((await h.runtime.used(handle)) > 0);
      await h.runtime.destroy(handle);
      assert.equal(await h.runtime.read(handle, "note.txt"), null);
    });

    test("one that stays up answers on its port, is suspended with its disks kept, and goes on", async (t) => {
      const h = await open(t);
      const { service, suspend, port, disks } = h.runtime.can;
      if (!service) return t.skip("nothing here stays up");
      const { handle } = await running(h);
      assert.equal(await h.runtime.exited(handle), null);
      if (port) await until(() => h.answers(handle));
      if (suspend) {
        await h.runtime.suspend(handle);
        assert.equal(await h.running(handle), false);
        if (disks) assert.ok(await h.disk(handle));
        await h.runtime.resume(handle);
        await until(() => h.running(handle));
        if (port) await until(() => h.answers(handle));
      }
    });
  });
}
