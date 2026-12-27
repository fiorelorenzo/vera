// One life of the service and of a runner working one card, killed with SIGKILL at the `CRASH_AT`th boundary: before and after each write of
// the state and each call to the tracker. Run again over the same directory, it picks up what the last life left (`crash.test.mjs`).
import { join } from "node:path";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const [dir] = process.argv.slice(2);
const crashAt = Number(process.env.CRASH_AT ?? 0);
const now = () => Number(process.env.NOW);
let boundaries = 0;
const boundary = () => {
  boundaries += 1;
  if (boundaries === crashAt) process.kill(process.pid, "SIGKILL");
};
const stepped = (target, name) => {
  const real = target[name].bind(target);
  target[name] = (...args) => {
    boundary();
    const result = real(...args);
    if (result instanceof Promise) return result.finally(boundary);
    boundary();
    return result;
  };
};

const tracker = fakeTracker({ file: join(dir, "tracker.json") });
for (const name of ["write", "exists", "readCard"]) stepped(tracker, name);
const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), now });
stepped(service.store, "update");

const { board } = service;
board.enqueue({ person: "ada@example.com", installation: "lin", delivery: "d1", sessionId: "s1", card: { id: "card-1", priority: 2, createdAt: "2026-01-01T00:00:00Z" } });
const claim = await board.assign({ runner: `runner-${now()}`, capacity: 1 });
if (claim) {
  board.say(claim, "started", { kind: "comment", body: "started" });
  board.say(claim, "thought", { kind: "activity", content: { type: "thought", body: "reading" } });
  await service.tick();
  board.say(claim, "finished", { kind: "comment", body: "finished" });
  board.release(claim);
}
await service.tick();
