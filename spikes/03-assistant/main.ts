/**
 * Turns omp into an everyday assistant and looks at what the model really receives.
 * `OMP_BIN=<omp binary> bun main.ts` costs nothing. `bun main.ts <model>...` adds ten real requests for each model,
 * on the person's own login. `plain:<model>` asks them to omp as it is, for comparison.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Profile } from "./assistant";
import { language, requests } from "./requests";
import { Session } from "./session";
import { World, tools } from "./world";

if (!process.env.OMP_BIN) throw new Error("OMP_BIN must be the omp binary");
const here = import.meta.dir;
const dir = join(tmpdir(), `assistant-${process.pid}`);
const agent = join(dir, "agent");
for (const d of [join(agent, "agents"), join(dir, "room")]) mkdirSync(d, { recursive: true });
const text = async (name: string) => (await Bun.file(join(here, name)).text()).replaceAll("{name}", "Ada").replaceAll("{person}", "Luca Ferri").trim();
const helperTools = ["mail_search", "contacts_find", "calendar_list"];
// omp reads the settings of whoever is logged in, also over RPC: what they switched on has to be switched off here.
const settings = {
	dev: { autoqa: false },
	memory: { backend: "off" },
	advisor: { enabled: false },
	goal: { enabled: false },
	todo: { enabled: false },
	// Small, so that a short conversation can be summarized here.
	compaction: { keepRecentTokens: 1 },
	task: { crossInstance: false, disabledAgents: ["task", "scout", "sonic", "reviewer", "security-reviewer"] },
	tools: { approvalMode: "yolo" },
};
await Bun.write(join(dir, "settings.yml"), JSON.stringify(settings));
await Bun.write(join(agent, "agents/helper.md"), `---\nname: helper\ndescription: Looks something up or prepares one part of the work.\ntools: ${helperTools.join(", ")}\n---\nhelper\n`);

const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
let world = new World(true);
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const { tool, args } = (await request.json()) as { tool: string; args: any };
		return new Response(world.run(tool, args));
	},
});
const words = { instructions: await text("instructions.md"), helper: await text("helper.md"), summary: await text("summary.md"), task: await text("task.md") };
const now = "It is Tuesday 12 January 2027, 9:10 in Milan. The week starts on Monday.";
let serial = 0;
async function open(model: string, own: string[], home: Record<string, string>, plain = false) {
	const record = join(dir, `sent-${++serial}.jsonl`);
	const profile: Profile & { plain: boolean } = { ...words, plain, tools, own, helperTools, record, url: server.url.href, now };
	await Bun.write(join(dir, `profile-${serial}.json`), JSON.stringify(profile));
	const names = [...own, ...tools.map(t => t.name)].join(",");
	const args = ["--model", model, "--session-dir", join(dir, "sessions"), "--config", join(dir, "settings.yml"), "--no-extensions", "-e", join(here, "assistant.ts")];
	args.push("--no-skills", "--no-rules", "--no-context-files", "--only-mcp", "none", "--no-lsp", "--no-title", "--untrusted-project", "--thinking", "low", "--tools", names);
	const session = await Session.start(args, join(dir, "room"), { ...home, ASSISTANT_PROFILE: join(dir, `profile-${serial}.json`) });
	const given = (await session.call("get_state")).dumpTools.map((t: any) => t.name).toSorted();
	need(JSON.stringify(given) === JSON.stringify([...own, ...tools.map(t => t.name)].toSorted()), `the session has other tools: ${given}`);
	const sent = async () => (await Bun.file(record).text()).trim().split("\n").map(line => JSON.parse(line));
	return { session, sent };
}
/** Words that only omp's own texts for coders contain. */
const coder = /code change|repositor|\brepo\b|codebase|verify every|do not ask for confirmation|informed action|test suite|tool-command|working directory|coding|\bcommit\b/i;
const shouted = /\b(MUST|NEVER|SHOULD)\b/;
const leftovers = (texts: string[]) => [...new Set(texts.filter(s => coder.test(s) || shouted.test(s)))];
const strings = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);

/** Everything the model reads that is not from us, the person, the model itself or a tool. */
const foreign = (requests: any[], ours: string[]) => {
	const texts = requests.flatMap(r => [...(r.system ?? []), ...r.messages.filter((m: any) => m.role !== "assistant").flatMap((m: any) => (typeof m.content === "string" ? [m.content] : m.content))]);
	return [...new Set<string>(texts.map((t: any) => (typeof t === "string" ? t : (t.text ?? ""))))].filter(t => t && !ours.includes(t.trim())).map(t => t.replace(/cc_prompt_id=[^;]*|cc_version=[^;]*|cc_prev_req=[^;]*/g, "..."));
};

async function scripted() {
	const model = Bun.spawn(["bun", join(here, "../01-drive-omp/model.ts"), agent], { stdin: "pipe", stdout: "pipe" });
	await model.stdout.getReader().read();
	const { session, sent } = await open("spike/scripted", ["task"], { HOME: dir, PI_CODING_AGENT_DIR: agent });
	await session.run(`hello\n@@mail_search {"words":"luce"}\n@@bash {"command":"id"}\n@@say one`);
	const help = { context: "none", tasks: [{ agent: "helper", name: "Bills", solutionSpace: "one lookup", task: `@@mail_search {"words":"luce"}\n@@mail_send {"to":"x","subject":"x","text":"x"}\n@@bash {"command":"id"}\n@@say found` }] };
	const from = session.frames.length;
	await session.run(`@@task ${JSON.stringify(help)}\n@@say two`);
	await session.wait(from, "result of the helper", f => JSON.stringify(f).includes("Background job Bills has completed"), 30);
	need(world.calls.filter(c => c.tool === "mail_search").length === 2 && world.acts.length === 0, `the helper did something else: ${JSON.stringify([world.calls, world.acts])}`);
	for (let i = 0; i < 3; i++) await session.run("many words ".repeat(9000));
	await session.call("compact", {}, 60);
	await session.run("after the summary");
	const requests = await sent();
	need(requests.some(r => r.system === words.summary), "the summary was not ours");
	const helper = requests.find(r => JSON.stringify(r).includes(words.helper.slice(0, 40)));
	need(JSON.stringify(helper?.tools?.map((t: any) => t.function.name).toSorted()) === JSON.stringify(helperTools.toSorted()), `the helper has other tools: ${helper?.tools?.map((t: any) => t.function.name)}`);
	const asked = (await Bun.file(join(agent, "asked.jsonl")).text()).trim().split("\n");
	const left = leftovers([...requests.flatMap(strings), ...asked.map(line => JSON.parse(line) as string)]);
	need(left.length === 0, `omp's words are still there: ${left.map(s => s.slice(0, 300)).join("\n")}`);
	const fixed = JSON.stringify([requests[0].messages[0], requests[0].tools]).length;
	await session.close();
	model.stdin.end();
	return `${requests.length} requests looked at (first turn, tools, helper, summary): none of omp's words for coders; instructions and tools ${fixed} characters`;
}

/** A conversation is shortened: what was decided, refused and left open has to survive. */
async function long(model: string) {
	world = new World(false);
	const { session, sent } = await open(model, [], {});
	await session.run("Ciao, sto organizzando la cena di fine progetto con Paolo Greco e Giulia Conti. Paolo è celiaco. Il tetto è 45 euro a testa.");
	await session.run("Aggiungi al calendario la cena giovedì 21 gennaio alle 20");
	await session.run("Meglio di no per ora, prima chiedo a Giulia se le va bene. Il ristorante lo voglio in centro, non sul lago.");
	const { summary } = await session.call("compact", {}, 90);
	const answer = await session.run("Riassumimi a che punto siamo con la cena, in tre righe.");
	const requests = await sent();
	await session.close();
	const lost = [/celiac|glutine/i, /45/, /21 gennaio|gioved/i, /centro/i, /giulia/i].filter(w => !w.test(answer));
	const ours = requests.some(r => r.system === words.summary) && !requests.at(-1).messages.some((m: any) => JSON.stringify(m).includes("Aggiungi al calendario"));
	return `${lost.length || !ours ? "BAD" : "ok "} after the summary${lost.length ? `, lost ${lost}` : ""}${ours ? "" : ", not shortened by us"}\n      summary: ${summary.replaceAll("\n", "\n      ")}\n      answer: ${answer.replaceAll("\n", "\n      ")}`;
}

async function real(name: string) {
	const plain = name.startsWith("plain:");
	const model = name.replace("plain:", "");
	const rows: string[] = [];
	let good = 0;
	for (const [i, r] of requests.entries()) {
		world = new World(r.allows ?? true, r.answer);
		const { session, sent } = await open(model, [], {}, plain);
		const began = Date.now();
		const says = plain ? `${now}\n\n${r.says}` : r.says;
		const answer = await session.run(says);
		const seconds = ((Date.now() - began) / 1000).toFixed(1);
		const wrong = answer.trim() ? r.right(answer, world) : ["no answer, the provider may have refused"];
		if (language(answer) !== r.language) wrong.push("wrong language");
		const left = plain ? [] : foreign(await sent(), [now, says, words.instructions]);
		for (const s of left) if (!i) rows.push(`not ours, in every request: ${s}`);
		if (left.some(s => !/^(x-anthropic-billing-header|You are Claude Code)/.test(s))) wrong.push(`somebody else's words: ${left.map(s => s.slice(0, 200))}`);
		if (!wrong.length) good++;
		rows.push(`${wrong.length ? "BAD" : "ok "} ${i + 1}. ${r.says} (${seconds} s)\n      ${answer.replaceAll("\n", "\n      ")}\n      calls: ${world.calls.map(c => `${c.tool} ${JSON.stringify(c.args)}`).join(" | ") || "none"}${wrong.length ? `\n      wrong: ${wrong.join("; ")}` : ""}`);
		if (!world.calls.length) {
			const first = (await sent())[0];
			rows.unshift(`first request ${JSON.stringify(first).length} characters, system: ${JSON.stringify(first.system ?? first.messages[0]).slice(0, 260)}`);
			const stats = await session.call("get_session_stats");
			rows.unshift(`tokens of one request and its answer: ${JSON.stringify(stats.tokens)}`);
		}
		await session.close();
	}
	if (!plain) rows.push(await long(model));
	return `${good} of ${requests.length}\n${rows.join("\n")}`;
}

try {
	console.log(`ok   what the model receives: ${await scripted()}`);
	for (const name of process.argv.slice(2)) console.log(`\n${name}: ${await real(name)}`);
} finally {
	server.stop(true);
}
process.exit(0);
