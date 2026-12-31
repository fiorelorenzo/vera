/**
 * The same work, on the same site and the same Chromium, with three ways of using a browser.
 * `OMP_BIN=<omp binary> bun main.ts <rounds> <model>...` makes paid requests on the login of whoever runs it.
 * OUTSIDE=1 and OUTSIDE=2 use public pages made by others. ONLY=<way or work> runs a part.
 */
import { once, ways } from "./bench";
import { again, outside } from "./outside";
import { work } from "./work";

const [rounds = "1", ...models] = process.argv.slice(2);
if (!process.env.OMP_BIN || !models.length) throw new Error("OMP_BIN=<omp binary> bun main.ts <rounds> <model>...");
const only = process.env.ONLY?.split(",");
const todo = Array.from({ length: Number(rounds) }, () => models.flatMap(model => (process.env.OUTSIDE ? (process.env.OUTSIDE === "2" ? again : outside) : work).flatMap(job => Object.keys(ways).map(way => ({ model, way, job }))))).flat().filter(t => !only || only.includes(t.way) || only.includes(t.job.name));
const results: Awaited<ReturnType<typeof once>>[] = [];
await Promise.all(
	Array.from({ length: 3 }, async () => {
		for (let t = todo.shift(); t; t = todo.shift()) {
			const r = await once(t.model, t.way, t.job).catch(e => ({ model: t.model, way: t.way, job: t.job.name, right: false, wrong: [`broken: ${e.message}`], answer: "", seconds: 0, turns: 0, calls: 0, tokens: {} as any, cost: 0 }));
			results.push(r);
			console.log(`${r.right ? "ok " : "BAD"} ${r.model.split("/")[1]} | ${r.way} | ${r.job} | ${r.seconds.toFixed(0)} s, ${r.turns} turns, ${r.calls} calls, ${JSON.stringify(r.tokens)} ${r.cost ?? ""}${r.right ? "" : `\n     ${r.wrong.join("; ").slice(0, 400)}\n     said: ${r.answer.slice(0, 300)}`}`);
		}
	}),
);
if (process.env.OUT) await Bun.write(process.env.OUT, JSON.stringify(results, null, 1));
const middle = (list: number[]) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;
for (const model of models)
	for (const way of Object.keys(ways)) {
		const mine = results.filter(r => r.model === model && r.way === way);
		if (mine.length) console.log(`${model.split("/")[1].padEnd(18)} ${way.padEnd(12)} right ${mine.filter(r => r.right).length} of ${mine.length} | middle: ${middle(mine.map(r => r.seconds)).toFixed(0)} s, ${middle(mine.map(r => r.turns))} turns, ${middle(mine.map(r => r.tokens.total ?? 0))} tokens | all: ${mine.reduce((s, r) => s + (r.cost ?? 0), 0).toFixed(3)} $`);
	}
process.exit(0);
