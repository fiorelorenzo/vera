// One life of the service merging a card whose base moved after it was asked about, killed with SIGKILL at the `CRASH_AT`th boundary: before and after each write of the state, of the tracker and of GitHub (a kill between two reads is a kill
// after the write before them). Run again over the same directory, it picks up what the last life left (`delivery-crash.test.mjs`).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { RECHECK_MS } from "./delivery.mjs";
import { fakeRepository } from "./github.fixture.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";

const [dir] = process.argv.slice(2);
const crashAt = Number(process.env.CRASH_AT ?? 0);
let at = Number(process.env.NOW);
const now = () => at;
let boundaries = 0;
let stepping = true;
const boundary = () => {
  if (stepping && (boundaries += 1) === crashAt) process.kill(process.pid, "SIGKILL");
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

const github = fakeRepository({ file: join(dir, "github.json"), boundary });
const tracker = fakeTracker({ file: join(dir, "tracker.json") });
stepped(tracker, "write");
const questions = createGateBroker({ dir: () => join(dir, "gates"), now });
const project = { id: "app", checks: [], proofs: {}, ci: true, rounds: 3, repos: [{ repo: "acme/app", branch: "main" }], delivery: { merge: "ask", method: "merge", preview: { trigger: "none" }, production: { trigger: "none" } } };
const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, owner: "ada@example.com", installations: [{ id: "lin" }], trackers: new Map([["lin", tracker]]), projects: [project], github: () => github.github, questions, strings: chatStrings("en").code, now });
stepped(service.store, "update");

const { board } = service;
board.enqueue({ person: "ada@example.com", installation: "lin", project: "app", delivery: "d1", card: { id: "card-1", identifier: "CARD-1", priority: 2, createdAt: "2026-01-01T00:00:00Z" } });
const claim = await board.assign({ runner: `runner-${at}`, capacity: 1 });
if (claim) {
  if (!github.sha(claim.branch)) github.push(claim.branch, { "a.txt": "mine" });
  if (!Object.keys(github.repo.pulls).length) github.open(claim.branch);
  await service.handoff(claim, { head: github.sha(claim.branch), openItems: [] });
}

// The base moves while the merge is asked about.
const card = service.store.state.cards["lin:card-1"];
if (card.state === "delivering" && !github.repo.moved) {
  stepping = false;
  github.push("main", { "b.txt": "moved" });
  github.repo.moved = true;
  github.save();
  stepping = true;
}

for (let i = 0; i < 7; i += 1) {
  // The person says yes to the merge they are first asked about, and has not answered a later one yet.
  for (const gate of (await questions.list({ status: "pending" })).gates) if (!gate.question.includes("You had already said yes")) await questions.resolve({ gateId: gate.id, resolution: gate.options[0] });
  await service.tick();
  at += RECHECK_MS;
}
writeFileSync(join(dir, "asked.json"), JSON.stringify((await questions.list({})).gates.map((gate) => gate.status)));
