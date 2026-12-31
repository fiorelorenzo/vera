/**
 * Lives on a computer beside its jobs and does everything there: files, git, omp, and the guard for when it wakes up.
 * It runs inside omp's own binary (`BUN_BE_BUN=1 omp there.ts`), so nothing else has to be installed. One JSON per line.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const say = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
let job: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">> | undefined;
let lost = 0;

/** The job and everything it started. */
function family(root: number) {
	const pairs = Bun.spawnSync(["ps", "-axo", "pid=,ppid="]).stdout.toString().trim().split("\n").map(l => l.trim().split(/\s+/).map(Number));
	const all = [root];
	for (let i = 0; i < all.length; i++) all.push(...pairs.filter(p => p[1] === all[i]).map(p => p[0]));
	return all;
}
const signal = (name: NodeJS.Signals) => {
	for (const pid of job ? family(job.pid) : []) try { process.kill(pid, name); } catch {}
};
/** A clock that jumps means the computer slept: the job is held still until the server says whose it is. */
function guard(url: string) {
	let last = Date.now();
	const timer = setInterval(async () => {
		const now = Date.now();
		const slept = now - last > 2000;
		last = now;
		if (!slept || !job) return;
		signal("SIGSTOP");
		const mine = await fetch(url, { signal: AbortSignal.timeout(5000) }).then(r => r.text()).catch(() => "");
		if (mine === "mine") signal("SIGCONT");
		else signal("SIGKILL"), (lost = Date.now()), clearInterval(timer), (job = undefined);
		last = Date.now();
	}, 200);
}

const can: Record<string, (m: any) => any> = {
	async sh(m) {
		const p = Bun.spawn(["bash", "-c", m.script], { stdin: m.input ? Buffer.from(m.input, "base64") : "ignore", stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited]);
		if (code) throw new Error(err);
		return Buffer.from(out).toString("base64");
	},
	put: m => (mkdirSync(dirname(m.path), { recursive: true }), writeFileSync(m.path, Buffer.from(m.data, "base64"))),
	/** Only what comes after `from`. */
	read: m => readFileSync(m.path).subarray(m.from ?? 0).toString("base64"),
	look: m => ({ size: statSync(m.path).size, head: createHash("sha256").update(readFileSync(m.path).subarray(0, m.known)).digest("hex") }),
	list: m => {
		const names = (() => { try { return readdirSync(m.root, { recursive: true, withFileTypes: true }); } catch { return []; } })();
		return names.filter(e => e.isFile()).map(e => {
			const full = join(e.parentPath, e.name);
			const s = statSync(full);
			return [full.slice(m.root.length + 1), `${s.size}-${s.mtimeMs}`];
		});
	},
	job: m => {
		job = Bun.spawn([process.execPath, ...m.args], { cwd: m.cwd, env: { ...process.env, BUN_BE_BUN: undefined }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		const mine = job;
		void (async () => {
			for await (const chunk of mine.stdout) say({ out: Buffer.from(chunk).toString("base64"), of: m.id });
			say({ over: m.id });
		})();
	},
	in: m => (job?.stdin.write(m.text), job?.stdin.flush(), undefined),
	end: () => void job?.stdin.end(),
	guard: m => guard(m.url),
	lost: () => lost,
};
let rest = "";
for await (const chunk of Bun.stdin.stream()) {
	const lines = (rest + new TextDecoder().decode(chunk)).split("\n");
	rest = lines.pop()!;
	for (const line of lines.filter(Boolean)) {
		const m = JSON.parse(line);
		void (async () => can[m.do](m))().then(v => say({ id: m.id, v: v ?? null }), e => say({ id: m.id, error: String(e.message ?? e) }));
	}
}
signal("SIGKILL");
