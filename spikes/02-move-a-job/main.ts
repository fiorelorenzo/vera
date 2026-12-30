/**
 * Moves a job between two computers while it works, and measures it. `OMP_BIN=<omp binary> bun main.ts [words]`
 * The computers are containers that share only the network, with different users and folders.
 */
import { deflateSync } from "node:zlib";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Computer, Job, type Tool } from "./computer";
import { Ahead, Outside, Safe, type Saved, snapshot } from "./safe";

const omp = process.env.OMP_BIN ?? "";
if (!omp) throw new Error("OMP_BIN must be the omp binary");
const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
const dir = join(tmpdir(), `move-a-job-${process.pid}`);
const model = Bun.spawn(["bun", join(import.meta.dir, "../01-drive-omp/model.ts"), dir], { stdin: "pipe", stdout: "pipe" });
await model.stdout.getReader().read();
// The scripted model has to accept pictures here.
const models = (await Bun.file(`${dir}/models.yml`).text()).replace("reasoning: false", "reasoning: false\n        input: [text, image]");

async function pair() {
	const laptop = await Computer.on(`laptop-${crypto.randomUUID().slice(0, 4)}`, "/home/luca", "/home/luca/Documenti/catalogo", dirname(omp));
	const cloud = await Computer.on(`cloud-${crypto.randomUUID().slice(0, 4)}`, "/work", "/work/repo", dirname(omp));
	for (const c of [laptop, cloud]) await c.put(`${c.agent}/models.yml`, Buffer.from(models)), await c.sh(`mkdir -p ${c.project}`);
	await laptop.sh(`cd ${laptop.project} && git init -qb main && printf 'one\\ntwo\\nthree\\nfour\\nfive\\n' > page.txt && echo node_modules > .gitignore && git add -A && git -c user.name=luca -c user.email=luca@example.com commit -qm start && git bundle create -q ${laptop.home}/all.bundle main`);
	const all = await laptop.bytes(`cat ${laptop.home}/all.bundle`);
	await cloud.put(`${cloud.home}/all.bundle`, all);
	await cloud.sh(`cd /work && rm -rf repo && git clone -qb main ${cloud.home}/all.bundle repo`);
	const base = await laptop.sh(`cd ${laptop.project} && git rev-parse HEAD`);
	return { laptop, cloud, safe: new Safe(crypto.randomUUID(), base) };
}

function picture(side: number) {
	const raw = Buffer.alloc(side * (side * 3 + 1));
	for (let y = 0; y < side; y++) crypto.getRandomValues(raw.subarray(y * (side * 3 + 1) + 1, (y + 1) * (side * 3 + 1)));
	const part = (type: string, data: Uint8Array) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0), body.copy(out, 4), out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
		return out;
	};
	const head = Buffer.from([0, 0, 0, side, 0, 0, 0, side, 8, 2, 0, 0, 0]);
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part("IHDR", head), part("IDAT", deflateSync(raw)), part("IEND", Buffer.alloc(0))]);
}

const saved: Saved[] = [];
const save = async (safe: Safe, on: Computer) => void saved.push(await safe.save(on));

/** The computer is switched off in the middle of a command. */
async function switchedOff() {
	const { laptop, cloud, safe } = await pair();
	const job = await Job.start(laptop, safe.id);
	await job.run("@@say remember the word lighthouse");
	await save(safe, laptop);
	const image = picture(200).toString("base64");
	await job.run("look at this", [{ type: "image", data: image, mimeType: "image/png" }]);
	await save(safe, laptop);
	await job.run(`@@bash {"command":"seq 1 60000"}\n@@bash {"command":"echo draft > new.txt; sed -i s/two/TWO/ page.txt; mkdir -p node_modules; echo skip > node_modules/x"}\n@@say done`);
	await save(safe, laptop);
	const from = job.frames.length;
	await job.call("prompt", { message: `@@bash {"command":"echo started >> new.txt; sleep 30"}\n@@say never` });
	await job.wait(from, "running command", f => f.type === "tool_execution_start");
	await Bun.sleep(400);
	await save(safe, laptop);
	await laptop.docker("kill");
	const at = performance.now();
	const restore = await safe.restore(cloud);
	const there = await Job.start(cloud, safe.id);
	const back = Math.round(performance.now() - at);
	const cut = safe.cut();
	need(cut.length === 1 && cut[0].includes("sleep 30"), `cut: ${cut}`);
	await there.run(`The computer went off while this was running, so nobody knows how far it got. Check before doing it again: ${cut.join("; ")}\n@@say noted`);
	const messages = await there.messages();
	need(messages.some(m => m.text.includes("lighthouse")), "the first message is gone");
	need(messages.some(m => m.raw.includes(image.slice(0, 200)) || /"data":"[A-Za-z0-9+/]{2000}/.test(m.raw)), "the picture is gone");
	const files = await cloud.sh(`cd ${cloud.project} && cat new.txt page.txt && ls -A && git status --short && git rev-parse HEAD`);
	need(files.includes("draft\nstarted") && files.includes("TWO") && !files.includes("node_modules\n") && files.includes(safe.base), `files: ${files}`);
	const spill = messages.map(m => /local:\/\/\d+\.log/.exec(m.text)?.[0]).find(Boolean);
	need(spill, "no long output was set aside, the check proves nothing");
	await there.run(`@@read {"path":"${spill}:59990-59995"}\n@@say read`);
	const after = await there.messages();
	need(after.some(m => m.role === "toolResult" && m.text.includes("59993")), "the long output is gone");
	await there.close();
	return `at work again in ${back} ms, ${restore} of them to put the files back; first message, picture, long output and changed files all there; omp does not tell the model that a command was cut, the server finds it and does`;
}

/** The lid closes in the middle of a command, the cloud goes on, the lid opens again. */
async function lidClosed() {
	const { laptop, cloud, safe } = await pair();
	let owner = "laptop";
	const lease = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(owner === "laptop" ? "mine" : "moved") });
	await laptop.put(`${laptop.home}/watch.sh`, await Bun.file(join(import.meta.dir, "watch.sh")).bytes());
	const job = await Job.start(laptop, safe.id);
	await laptop.sh(`(setsid bash ${laptop.home}/watch.sh ${laptop.home}/job.pid http://127.0.0.1:${lease.port} >/dev/null 2>&1 &)`);
	await job.run("@@say the first word was harbour");
	const from = job.frames.length;
	await job.call("prompt", { message: `@@bash {"command":"for i in $(seq 1 200); do echo $i >> count.txt; sleep 0.1; done"}\n@@say never` });
	await job.wait(from, "running command", f => f.type === "tool_execution_start");
	await Bun.sleep(1000);
	await save(safe, laptop);
	const known = safe.tree;
	// A short sleep changes nothing: the job is still the laptop's.
	await laptop.docker("pause");
	await Bun.sleep(3000);
	await laptop.docker("unpause");
	await Bun.sleep(1500);
	const short = Number(await laptop.sh(`tail -1 ${laptop.project}/count.txt`));
	await save(safe, laptop);
	const kept = safe.tree;
	await laptop.docker("pause");
	owner = "cloud";
	await safe.restore(cloud);
	const there = await Job.start(cloud, safe.id);
	await there.run(`@@bash {"command":"sed -i s/four/FOUR/ page.txt; echo from the cloud > cloud.txt"}\n@@say the cloud went on`);
	await save(safe, cloud);
	await there.close();
	const opened = Date.now();
	await laptop.docker("unpause");
	await Bun.sleep(2500);
	const lines = Number(await laptop.sh(`tail -1 ${laptop.project}/count.txt`));
	await Bun.sleep(1000);
	need(lines === Number(await laptop.sh(`tail -1 ${laptop.project}/count.txt`)), "two copies of the job are at work");
	const stopped = Number(await laptop.sh(`cat ${laptop.home}/job.pid.lost || echo 0`)) - opened;
	need(stopped > 0 && stopped < 1000, `the laptop did not stop in time: ${stopped} ms`);
	need(known !== kept && short > 15, "the short sleep stopped the job");
	// Back on the laptop, whose files went on a little after the last save.
	const now = await snapshot(laptop);
	need(now !== kept, "the laptop had nothing newer, the check proves nothing");
	await laptop.put(`${laptop.home}/save.bundle`, safe.bundle!);
	const merged = await laptop.sh(`cd ${laptop.project} && git update-ref refs/vera/here refs/vera/save && git fetch -q ${laptop.home}/save.bundle +refs/vera/save:refs/vera/save && git merge-tree --write-tree --name-only --merge-base=${kept} refs/vera/here refs/vera/save`);
	const tree = merged.split("\n")[0];
	await laptop.sh(`cd ${laptop.project} && git read-tree --reset -u ${tree} && git reset -q`);
	await laptop.put(`${laptop.sessions}/${safe.logName}`, safe.log);
	const home = await Job.start(laptop, safe.id);
	const all = await home.messages();
	need(all.some(m => m.text.includes("harbour")) && all.some(m => m.text.includes("the cloud went on")), "part of the conversation is gone");
	const files = await laptop.sh(`cd ${laptop.project} && cat page.txt cloud.txt && tail -1 count.txt`);
	need(files.includes("FOUR") && files.includes("from the cloud") && files.endsWith(String(lines)), `files: ${files}`);
	// The same line changed in both places is a question, never a choice made alone.
	await laptop.sh(`cd ${laptop.project} && sed -i s/one/LAPTOP/ page.txt`);
	await cloud.sh(`cd ${cloud.project} && sed -i s/one/CLOUD/ page.txt`);
	await snapshot(laptop), await snapshot(cloud);
	const other = await cloud.bytes(`cd ${cloud.project} && git bundle create -q - refs/vera/save ^${safe.base}`);
	await laptop.put(`${laptop.home}/other.bundle`, other);
	const clash = await laptop.sh(`cd ${laptop.project} && git fetch -q ${laptop.home}/other.bundle +refs/vera/save:refs/vera/other; git merge-tree --write-tree --name-only --merge-base=${tree} refs/vera/save refs/vera/other || true`);
	need(/CONFLICT.*page\.txt/.test(clash), `a double change was not noticed: ${clash}`);
	await home.close();
	lease.stop(true);
	return `a short sleep changes nothing; after a long one the laptop stopped its copy ${stopped} ms after waking, and what it had written after the last save was kept; there and back with the first message, the work of both and no copy running twice; the same line changed twice is noticed`;
}

/** Something is sent outside right before the computer disappears. */
async function sentOnce() {
	const { laptop, cloud, safe } = await pair();
	const outside = new Outside();
	const mail: Tool = { name: "send_mail", description: "Sends a mail", parameters: { type: "object", required: ["to", "text"], properties: { to: { type: "string" }, text: { type: "string" } } }, run: a => outside.act(a.to, a.text) };
	const job = await Job.start(laptop, safe.id, [mail]);
	await job.run("@@say ready");
	await save(safe, laptop);
	const send = `@@send_mail {"to":"giulia@example.com","text":"The catalogue is ready"}\n@@say sent`;
	await job.run(send);
	await laptop.docker("kill");
	need(outside.done.length === 1, "nothing was sent");
	await safe.restore(cloud);
	const missing = outside.resume(safe.log);
	need(missing.length === 1, "the server does not see what the job forgot");
	const there = await Job.start(cloud, safe.id, [mail]);
	need(!(await there.messages()).some(m => m.text.includes("giulia")), "the save was newer than the mail, the check proves nothing");
	await there.run(`Already done by this job, after the last save: ${missing.map(m => `${m.to}: ${m.text}`).join("; ")}\n@@say noted`);
	await there.run(send);
	await there.run(send.replace("The catalogue is ready", "Hello, here is the finished catalogue"));
	need(outside.done.length === 1, "the mail left twice");
	need((await there.messages()).filter(m => m.role === "toolResult" && m.text.includes("has to confirm")).length === 2, "the job was not told");
	await there.run(send.replaceAll("giulia", "marta"));
	need(outside.done.length === 2, "a mail to somebody else was stopped");
	outside.confirm("giulia@example.com");
	await there.run(send.replace("The catalogue is ready", "One more page"));
	need(outside.done.length === 3, "the person's confirmation did not count");
	await there.close();
	return "the save did not hold the mail, the server did: the job is told on return, and any other mail to that person waits for a confirmation, whatever its words";
}

/** 130 photos copied ahead, with the lid closed halfway. */
async function photos() {
	const { laptop } = await pair();
	const folder = `${laptop.home}/Foto`;
	await laptop.sh(`mkdir -p ${folder} && cd ${folder} && for i in $(seq 1 130); do head -c 300000 /dev/urandom > $i.jpg; done`);
	const ahead = new Ahead();
	const speed = 20;
	const first = ahead.copy(laptop, folder, speed);
	await Bun.sleep(7000);
	await laptop.docker("pause");
	const half = await first;
	await laptop.docker("unpause");
	const rest = await ahead.copy(laptop, folder, speed);
	need(half.files < 130 && rest.files === 130 && half.sent + rest.sent === 130 * 300_000, `sent ${half.sent} then ${rest.sent}`);
	const full = 1_200_000_000;
	return `at ${speed} Mbit/s ${half.files} photos of 130 had left when the lid closed, the others left later and none twice. By arithmetic 1.2 GB take ${Math.round((full * 8) / 20e6 / 60)} minutes at 20 Mbit/s and ${((full * 8) / 100e6 / 60).toFixed(1)} at 100`;
}

const checks = { "the computer is switched off": switchedOff, "the lid closes and opens": lidClosed, "a mail is sent once": sentOnce, "photos are copied ahead": photos };
let failed = 0;
try {
	for (const [name, check] of Object.entries(checks)) {
		if (process.argv[2] && !name.includes(process.argv[2])) continue;
		const at = performance.now();
		const [ok, note] = await check().then(n => [true, n] as const, e => [false, String(e.stack ?? e)] as const);
		if (!ok) failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${name} (${((performance.now() - at) / 1000).toFixed(1)} s)\n     ${note}`);
	}
	const by = (k: "bytes" | "ms") => saved.map(s => s[k]).sort((a, b) => a - b);
	if (saved.length) console.log(`\n${saved.length} saves, bytes ${by("bytes")}, ms ${by("ms")}, whole conversation again ${saved.filter(s => s.whole).length}`);
} finally {
	await Computer.offAll();
	model.stdin.end();
}
process.exit(failed ? 1 : 0);
