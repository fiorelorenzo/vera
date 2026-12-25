// Preloaded (`node --import`) into the head and the projects service of the payer scenarios: the timers that do background work (the
// quick prompts' every five minutes, the project notes' every two) run every three seconds, so the run waits for seconds, not for
// minutes. Only the intervals `PAYERS_TICKS` names change; the jobs themselves, and what counts as due, are the product's.
const shortened = new Set((process.env.PAYERS_TICKS ?? "").split(",").filter(Boolean).map(Number));
const real = globalThis.setInterval;
globalThis.setInterval = (task, delay, ...args) => real(task, shortened.has(delay) ? 3_000 : delay, ...args);
