/** One omp session on this computer, driven over RPC. */
type Frame = Record<string, any>;

export class Session {
	frames: Frame[] = [];
	#news: (() => void)[] = [];
	#serial = 0;
	#p;
	constructor(args: string[], cwd: string, env: Record<string, string | undefined>) {
		this.#p = Bun.spawn([process.env.OMP_BIN!, "--mode", "rpc-ui", ...args], { cwd, env: { ...process.env, ...env }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
		void this.#read();
	}
	static async start(args: string[], cwd: string, env: Record<string, string | undefined>) {
		const session = new Session(args, cwd, env);
		await session.wait(0, "ready", f => f.type === "ready", 60);
		return session;
	}
	async #read() {
		let rest = "";
		const decoder = new TextDecoder();
		for await (const chunk of this.#p.stdout) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
			rest = lines.pop()!;
			for (const line of lines) {
				if (!line.startsWith("{")) continue;
				const f = JSON.parse(line) as Frame;
				this.frames.push(f);
				for (const wake of this.#news.splice(0)) wake();
			}
		}
	}
	send(frame: Frame) {
		this.#p.stdin.write(`${JSON.stringify(frame)}\n`);
		this.#p.stdin.flush();
	}
	async wait(from: number, what: string, wanted: (f: Frame) => boolean, seconds = 30): Promise<Frame> {
		const end = Date.now() + seconds * 1000;
		for (;;) {
			const found = this.frames.slice(from).find(wanted);
			if (found) return found;
			const left = end - Date.now();
			if (left <= 0) throw new Error(`no ${what} in ${seconds}s, saw ${this.frames.slice(from).map(f => f.type)}`);
			await Promise.race([new Promise<void>(r => this.#news.push(r)), Bun.sleep(left)]);
		}
	}
	async call(type: string, body: Frame = {}, seconds = 30): Promise<any> {
		const id = `r${++this.#serial}`;
		const from = this.frames.length;
		this.send({ id, type, ...body });
		const answer = await this.wait(from, `answer to ${type}`, f => f.type === "response" && f.id === id, seconds);
		if (!answer.success) throw new Error(`${type}: ${answer.error}`);
		return answer.data;
	}
	async run(message: string, seconds = 120): Promise<string> {
		const from = this.frames.length;
		await this.call("prompt", { message });
		await this.wait(from, "end of the work", f => f.type === "session_settled", seconds);
		return (await this.call("get_last_assistant_text")).text ?? "";
	}
	async close() {
		this.#p.stdin.end();
		await Promise.race([this.#p.exited, Bun.sleep(8000)]);
		this.#p.kill();
	}
}
