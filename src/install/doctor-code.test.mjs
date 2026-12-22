import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveCode } from "../services/code/http.mjs";
import { createCodeService } from "../services/code/service.mjs";
import { fakeTracker } from "../services/code/tracker.fixture.mjs";
import { TrackerError } from "../services/code/tracker.mjs";
import { collectChecks } from "../services/self-monitor/self-monitor.mjs";
import { checkCode } from "./doctor-code.mjs";

test("a quiet runner and a revoked token fail their rows and say what to do, and a stopped service fails its own", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "doctor-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const tracker = fakeTracker();
  const service = createCodeService({ stateDir: dir, installations: [{ id: "lin", credential: "LINEAR_TOKEN" }], trackers: new Map([["lin", tracker]]), now: () => clock.at });
  const server = serveCode({ port: 0, status: service.status });
  await once(server, "listening");
  const tenant = { features: { code: true }, code: { port: server.address().port } };
  const rows = async () => (await checkCode(tenant)).map((row) => `${row.name}: ${row.status}${row.reason ? ` ${row.reason}` : ""}`);

  await service.board.assign({ runner: "laptop", capacity: 1 });
  await service.tick();
  assert.deepEqual(await rows(), ["code: pass", "code tracker lin: pass", "code runner laptop: pass"]);

  clock.at += 3 * 60_000;
  tracker.check = async () => {
    throw new TrackerError("auth", "token revoked");
  };
  await service.tick();
  const [, token, runner] = await rows();
  assert.match(token, /tracker lin: fail .*token revoked.*LINEAR_TOKEN.*veractl up/);
  assert.match(runner, /runner laptop: fail not heard from since 2026-03-04T10:00:00.000Z.*runner service/);

  service.board.forget("laptop");
  assert.equal((await rows()).length, 2);

  server.closeAllConnections();
  server.close();
  await once(server, "close");
  assert.match((await rows())[0], /code: fail .*docker logs vera-code/);
});

test("with Vera Code off there is no row, and the installation's check asks it when it is on", async () => {
  assert.deepEqual(await checkCode({ features: { code: false } }), []);
  const { results, ran } = await collectChecks({ tenant: { domain: "vera.example.test", features: {} }, ps: async () => null, ingress: async () => ({ status: "pass" }), serversDue: false, code: async () => [{ name: "code runner laptop", status: "fail", reason: "gone" }] });
  assert.ok(ran.includes("code"));
  assert.deepEqual(results.filter((row) => row.group === "code"), [{ name: "code runner laptop", status: "fail", reason: "gone", group: "code" }]);
});
