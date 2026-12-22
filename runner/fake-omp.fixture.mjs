// A fake omp that plays a golden transcript back: `node fake-omp.fixture.mjs <transcript.jsonl> [launch]`. It says what omp said until the runner wrote something, waits for
// that command, and goes on; a command of another type than the recorded one ends it with status 2. Ids of the answers follow the ids of the commands received.
import { createInterface } from "node:readline";
import { readTranscript } from "./contract/transcript.mjs";

const [file, launch = "1"] = process.argv.slice(2);
const steps = readTranscript(file).filter((entry) => entry.launch === Number(launch));
const ids = new Map();
let at = 0;

/** Writes what omp said up to the next thing the runner wrote; a recorded kill leaves the process waiting for its own. */
function emit() {
  while (at < steps.length && steps[at].dir === "out") {
    const { frame } = steps[at++];
    process.stdout.write(`${JSON.stringify(ids.has(frame.id) ? { ...frame, id: ids.get(frame.id) } : frame)}\n`);
  }
}

emit();
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line);
    const step = steps[at];
    if (step?.dir !== "in" || step.frame.type !== message.type) {
      process.stderr.write(`fake omp: got ${message.type}, the transcript expects ${step?.dir === "in" ? step.frame.type : "nothing"}\n`);
      process.exit(2);
    }
    at++;
    if (step.frame.id !== undefined) ids.set(step.frame.id, message.id);
    emit();
  })
  .on("close", () => process.exit(0));
