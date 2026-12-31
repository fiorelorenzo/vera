/**
 * The same move between two real computers: a Mac reached over the network and this one.
 * `OMP_BIN=<omp binary> REMOTE=<ssh name> REMOTE_DIR=<folder there with the same omp version as "omp"> bun real.ts`
 */
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Computer, Job } from "./computer";
import { Safe, type Saved, snapshot } from "./safe";

const { OMP_BIN: omp, REMOTE: remote, REMOTE_DIR: folder } = process.env;
if (!omp || !remote || !folder) throw new Error("OMP_BIN, REMOTE and REMOTE_DIR are needed");
const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
const dir = join(tmpdir(), `move-a-job-${process.pid}`);
const model = Bun.spawn(["bun", join(import.meta.dir, "../01-drive-omp/model.ts"), dir], { stdin: "pipe", stdout: "pipe" });
await model.stdout.getReader().read();
const models = await Bun.file(`${dir}/models.yml`).text();
const modelPort = models.match(/127\.0\.0\.1:(\d+)/)![1];
let owner = "laptop";
const lease = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(owner === "laptop" ? "mine" : "moved") });

/** A computer reached through `there.ts`, whatever its system. */
class Real extends Computer {
	#p!: Bun.Subprocess<"pipe", "pipe", "ignore">;
	#waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
	#out: { push(b: Uint8Array): void; end(): void } | undefined;
	#id = 0;
	static async reach(name: string, home: string, project: string, command: string[]) {
		const c = new Real(name, home, project);
		c.#p = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		void c.#read();
		await c.sh(`rm -rf '${home}' && mkdir -p '${c.agent}' '${c.sessions}'`);
		return c;
	}
	async #read() {
		let rest = "";
		const decoder = new TextDecoder();
		for await (const chunk of this.#p.stdout) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
			rest = lines.pop()!;
			for (const line of lines.filter(l => l.startsWith("{"))) {
				const m = JSON.parse(line);
				if (m.out) this.#out?.push(Buffer.from(m.out, "base64"));
				else if (m.over) this.#out?.end();
				else {
					const w = this.#waiting.get(m.id);
					this.#waiting.delete(m.id);
					m.error ? w?.fail(new Error(`${this.name}: ${m.error}`)) : w?.done(m.v);
				}
			}
		}
		this.#out?.end();
		for (const w of this.#waiting.values()) w.fail(new Error(`${this.name} is gone`));
	}
	ask(what: string, m: object = {}): Promise<any> {
		const id = ++this.#id;
		return new Promise((done, fail) => {
			this.#waiting.set(id, { done, fail });
			this.#p.stdin.write(`${JSON.stringify({ id, do: what, ...m })}\n`);
			this.#p.stdin.flush();
		});
	}
	override async bytes(script: string, input?: Uint8Array) {
		return Buffer.from(await this.ask("sh", { script, input: input && Buffer.from(input).toString("base64") }), "base64");
	}
	override put(path: string, data: Uint8Array) {
		return this.ask("put", { path, data: Buffer.from(data).toString("base64") });
	}
	override look = (path: string, known: number) => this.ask("look", { path, known });
	override read = async (path: string, from = 0) => Buffer.from(await this.ask("read", { path, from }), "base64");
	override list = (root: string) => this.ask("list", { root });
	override omp(args: string[]) {
		const parts: Uint8Array[] = [];
		let wake = () => {}, over = false;
		let left = () => {};
		const exited = new Promise<void>(done => (left = done));
		this.#out = { push: b => (parts.push(b), wake()), end: () => ((over = true), wake(), left()) };
		void this.ask("job", { args, cwd: this.project });
		const stdout = (async function* () {
			for (;;) {
				while (parts.length) yield parts.shift()!;
				if (over) return;
				await new Promise<void>(done => (wake = done));
			}
		})();
		return { stdin: { write: (text: string) => void this.ask("in", { text }), flush() {}, end: () => void this.ask("end") }, stdout, exited };
	}
	off() {
		this.#p.kill();
	}
}

const port = (p: string | number) => ["-R", `${p}:127.0.0.1:${p}`];
const mark = `trial-${process.pid}`;
const mac = () => Real.reach("mac", `${folder}/luca`, `${folder}/luca/Documents/catalogo`, ["ssh", "-T", "-o", "BatchMode=yes", ...port(modelPort), ...port(lease.port!), remote, `exec env HOME=${folder}/luca BUN_BE_BUN=1 ${folder}/omp ${folder}/there.ts ${mark}`]);
/** What happens to all its processes at once, from outside, as when the lid closes or the power goes. */
const whole = async (action: "STOP" | "CONT" | "KILL") => {
	const script = `r=$(pgrep -f "there.ts ${mark}" | tail -1); all=$(ps -axo pid=,ppid= | awk -v r="$r" '{p[$1]=$2} END {for (i in p) {j=i; while (j && j!=r) j=p[j]; if (j==r) print i}}'); kill -${action} $all; echo $all | wc -w`;
	const p = Bun.spawn(["ssh", "-o", "BatchMode=yes", remote, "bash -s"], { stdin: Buffer.from(script), stdout: "pipe", stderr: "pipe" });
	const [count, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
	need(Number(count) > 1, `${action} reached ${count} processes ${err}`);
};
const box = `move-a-job-${process.pid}-cloud`;
Bun.spawnSync(["docker", "run", "-d", "--rm", "--network", "host", "--name", box, "-v", `${dirname(omp)}:/opt/omp:ro`, "-v", `${import.meta.dir}:/trial:ro`, "move-a-job", "sleep", "infinity"]);
const cloudNow = () => Real.reach("cloud", "/work", "/work/repo", ["docker", "exec", "-i", "-e", "HOME=/work", "-e", "BUN_BE_BUN=1", box, "/opt/omp/omp", "/trial/there.ts"]);

const saved: Saved[] = [];
const save = async (safe: Safe, on: Computer) => saved.push(await safe.save(on));
async function pair() {
	owner = "laptop";
	const laptop = await mac();
	const cloud = await cloudNow();
	for (const c of [laptop, cloud]) await c.put(`${c.agent}/models.yml`, Buffer.from(models)), await c.sh(`mkdir -p '${c.project}'`);
	await laptop.sh(`cd '${laptop.project}' && git init -qb main && printf 'one\\ntwo\\nthree\\nfour\\nfive\\n' > page.txt && echo node_modules > .gitignore && printf '#!/bin/sh\\necho hi\\n' > run.sh && chmod +x run.sh && git add -A && git -c user.name=luca -c user.email=luca@example.com commit -qm start && git bundle create -q '${laptop.home}/all.bundle' main`);
	await cloud.put(`${cloud.home}/all.bundle`, await laptop.read(`${laptop.home}/all.bundle`));
	await cloud.sh(`rm -rf ${cloud.project} && git clone -qb main ${cloud.home}/all.bundle ${cloud.project}`);
	return { laptop, cloud, safe: new Safe(crypto.randomUUID(), await laptop.sh(`cd '${laptop.project}' && git rev-parse HEAD`)) };
}

async function there(on: Computer, safe: Safe) {
	const at = performance.now();
	const files = await safe.restore(on);
	const job = await Job.start(on, safe.id);
	return { job, files, ms: Math.round(performance.now() - at) };
}

async function switchedOff() {
	const { laptop, cloud, safe } = await pair();
	const job = await Job.start(laptop, safe.id);
	await job.run("@@say remember the word lighthouse");
	await save(safe, laptop);
	await job.run(`@@bash {"command":"seq 1 60000"}\n@@bash {"command":"echo 'però è già qui' > 'Città è.txt'; perl -pi -e s/two/TWO/ page.txt; mkdir -p node_modules; echo skip > node_modules/x"}\n@@say done`);
	await save(safe, laptop);
	const from = job.frames.length;
	await job.call("prompt", { message: `@@bash {"command":"echo started >> new.txt; sleep 30"}\n@@say never` });
	await job.wait(from, "running command", f => f.type === "tool_execution_start");
	await Bun.sleep(800);
	await save(safe, laptop);
	await whole("KILL");
	laptop.off();
	const { job: next, files, ms } = await there(cloud, safe);
	need(safe.cut().length === 1 && safe.cut()[0].includes("sleep 30"), `cut: ${safe.cut()}`);
	await next.run(`@@bash {"command":"uname; cat page.txt 'Città è.txt' new.txt; ls -A; ls -l run.sh"}\n@@say on the other computer`);
	const messages = await next.messages();
	const text = messages.map(m => m.text).join("\n");
	need(text.includes("lighthouse"), "the first message is gone");
	need(text.includes("Linux") && text.includes("TWO") && text.includes("però è già qui") && text.includes("started") && /-rwx\S+.*run\.sh/.test(text), `files: ${text.slice(-600)}`);
	const spill = /local:\/\/\d+\.log/.exec(text)?.[0];
	await next.run(`@@read {"path":"${spill}:59990-59995"}\n@@say read`);
	need((await next.messages()).at(-2)!.text.includes("59993"), "the long output is gone");
	// And back, to a Mac that starts from nothing but its copy of the repository.
	await save(safe, cloud);
	await next.close();
	const again = await mac();
	await again.put(`${again.agent}/models.yml`, Buffer.from(models));
	await again.put(`${again.home}/all.bundle`, await cloud.read(`${cloud.home}/all.bundle`));
	await again.sh(`mkdir -p '${dirname(again.project)}' && git clone -qb main '${again.home}/all.bundle' '${again.project}'`);
	const back = await there(again, safe);
	await back.job.run(`@@bash {"command":"uname; cat page.txt; git status --short"}\n@@say home`);
	const all = (await back.job.messages()).map(m => m.text).join("\n");
	need(all.includes("lighthouse") && all.includes("on the other computer") && all.includes("Darwin"), "part of the conversation is gone");
	await back.job.close();
	again.off(), cloud.off();
	return `on Linux in ${ms} ms, ${files} of them for the files; back on the Mac in ${back.ms} ms, ${back.files} for the files. Conversation, long output, changed files, a name with accents and an executable file are all there`;
}

async function lidClosed() {
	const { laptop, cloud, safe } = await pair();
	const job = await Job.start(laptop, safe.id);
	await laptop.ask("guard", { url: `http://127.0.0.1:${lease.port}` });
	await job.run("@@say the first word was harbour");
	const from = job.frames.length;
	await job.call("prompt", { message: `@@bash {"command":"for i in $(seq 1 400); do echo $i >> count.txt; sleep 0.1; done"}\n@@say never` });
	await job.wait(from, "running command", f => f.type === "tool_execution_start");
	await Bun.sleep(1000);
	await whole("STOP");
	await Bun.sleep(3000);
	await whole("CONT");
	await Bun.sleep(1500);
	const short = Number(await laptop.sh(`tail -1 '${laptop.project}/count.txt'`));
	await save(safe, laptop);
	const kept = safe.tree;
	await Bun.sleep(1000);
	await whole("STOP");
	owner = "cloud";
	const { job: next } = await there(cloud, safe);
	await next.run(`@@bash {"command":"perl -pi -e s/four/FOUR/ page.txt; echo from the cloud > cloud.txt"}\n@@say the cloud went on`);
	await save(safe, cloud);
	await next.close();
	const opened = Date.now();
	const clock = Number(await (async () => { const p = Bun.spawn(["ssh", remote, "perl -MTime::HiRes=time -e 'print int(time*1000)'"]); return new Response(p.stdout).text(); })()) - Date.now();
	const at = Date.now();
	await whole("CONT");
	await Bun.sleep(2500);
	const lines = Number(await laptop.sh(`tail -1 '${laptop.project}/count.txt'`));
	await Bun.sleep(1200);
	need(lines === Number(await laptop.sh(`tail -1 '${laptop.project}/count.txt'`)), "two copies of the job are at work");
	const stopped = (await laptop.ask("lost")) - clock - at;
	need(short > 15 && (await laptop.ask("lost")), `the short sleep stopped the job: ${short}`);
	const now = await snapshot(laptop);
	need(now !== kept, "the laptop had nothing newer, the check proves nothing");
	await laptop.put(`${laptop.home}/save.bundle`, safe.bundle!);
	const merged = (await laptop.sh(`cd '${laptop.project}' && git update-ref refs/vera/here refs/vera/save && git fetch -q '${laptop.home}/save.bundle' +refs/vera/save:refs/vera/save && git merge-tree --write-tree --merge-base=${kept} refs/vera/here refs/vera/save`)).split("\n")[0];
	await laptop.sh(`cd '${laptop.project}' && git read-tree --reset -u ${merged} && git reset -q`);
	const files = await laptop.sh(`cd '${laptop.project}' && cat page.txt cloud.txt && tail -1 count.txt`);
	need(files.includes("FOUR") && files.includes("from the cloud") && files.endsWith(String(lines)), `files: ${files}`);
	laptop.off(), cloud.off();
	return `a short sleep changed nothing; after a long one the Mac stopped its copy within ${stopped} ms of the order to wake, the time of the network included, and its files and the cloud's were joined (${Date.now() - opened > 0 ? "both kept" : ""})`;
}

async function photos() {
	const { laptop, cloud } = await pair();
	await laptop.sh(`mkdir -p '${laptop.home}/Foto' && cd '${laptop.home}/Foto' && for i in $(seq 1 130); do head -c 3000000 /dev/urandom > $i.jpg; done`);
	const p = Bun.spawn(["bash", "-c", `ssh -o BatchMode=yes ${remote} "tar -C '${laptop.home}/Foto' -cf - ." | wc -c`], { stdout: "pipe" });
	const at = performance.now();
	const bytes = Number(await new Response(p.stdout).text());
	const seconds = (performance.now() - at) / 1000;
	need(bytes > 390_000_000, `only ${bytes}`);
	laptop.off(), cloud.off();
	const speed = (bytes * 8) / 1e6 / seconds;
	return `130 photos of 3 MB, ${Math.round(bytes / 1e6)} MB, left the Mac in ${Math.round(seconds)} s, ${Math.round(speed)} Mbit/s on this network`;
}

let failed = 0;
for (const [name, check] of Object.entries({ "the Mac is switched off, there and back": switchedOff, "the lid closes and opens": lidClosed, "photos are copied ahead": photos })) {
	if (process.argv[2] && !name.includes(process.argv[2])) continue;
	const [ok, note] = await check().then(n => [true, n] as const, e => [false, String(e.stack ?? e).slice(0, 900)] as const);
	if (!ok) failed++, await whole("KILL").catch(() => {});
	console.log(`${ok ? "ok  " : "FAIL"} ${name}\n     ${note}`);
}
console.log(`saves: ${saved.map(s => `${s.bytes} bytes in ${s.ms} ms`).join(", ")}`);
Bun.spawnSync(["docker", "rm", "-f", box]);
lease.stop(true);
model.stdin.end();
process.exit(failed ? 1 : 0);
