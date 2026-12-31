/** A computer of the trial: a container with its own files and processes, and one omp session driven over RPC. */
import { $ } from "bun";

type Frame = Record<string, any>;
export type Tool = { name: string; description: string; parameters: object; run(args: any): string };

export class Computer {
	static made: Computer[] = [];
	protected constructor(readonly name: string, readonly home: string, readonly project: string) {}
	get agent() {
		return `${this.home}/.omp/agent`;
	}
	get sessions() {
		return `${this.home}/jobs`;
	}

	static async on(name: string, home: string, project: string, ompDir: string) {
		const box = new Computer(`move-a-job-${process.pid}-${name}`, home, project);
		await $`docker run -d --rm --network host --name ${box.name} -v ${ompDir}:/opt/omp:ro -e HOME=${home} move-a-job sleep infinity`.quiet();
		Computer.made.push(box);
		await box.sh(`mkdir -p ${box.agent} ${box.sessions}`);
		return box;
	}

	async bytes(script: string, input?: Uint8Array): Promise<Uint8Array> {
		const p = Bun.spawn(["docker", "exec", "-i", this.name, "bash", "-c", script], { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited]);
		if (code) throw new Error(`${this.name}: ${script.slice(0, 120)}: ${err}`);
		return out;
	}
	async sh(script: string, input?: Uint8Array) {
		return new TextDecoder().decode(await this.bytes(script, input)).trim();
	}
	put(path: string, data: Uint8Array) {
		return this.sh(`mkdir -p "$(dirname '${path}')" && cat > '${path}'`, data);
	}
	/** Size of a file, and the hash of its first part. */
	async look(path: string, known: number) {
		const [size, head] = (await this.sh(`stat -c %s '${path}' && head -c ${known} '${path}' | sha256sum | cut -c1-64`)).split("\n");
		return { size: Number(size), head };
	}
	read(path: string, from = 0) {
		return this.bytes(`tail -c +${from + 1} '${path}'`);
	}
	/** Every file below a folder, with something that changes when it changes. */
	async list(root: string) {
		const list = await this.sh(`[ -d '${root}' ] && cd '${root}' && find . -type f -printf '%P\\t%s-%T@\\n' || true`);
		return list.split("\n").filter(Boolean).map(l => l.split("\t") as [string, string]);
	}
	omp(args: string[]): { stdin: { write(text: string): unknown; flush(): unknown; end(): unknown }; stdout: AsyncIterable<Uint8Array>; exited: Promise<unknown> } {
		const run = `cd ${this.project} && echo $$ > ${this.home}/job.pid && exec /opt/omp/omp ${args.join(" ")}`;
		return Bun.spawn(["docker", "exec", "-i", this.name, "bash", "-c", run], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
	}
	docker(action: "kill" | "pause" | "unpause") {
		return $`docker ${action} ${this.name}`.quiet();
	}
	static async offAll() {
		for (const box of Computer.made) await $`docker unpause ${box.name}`.quiet().nothrow(), await $`docker rm -f ${box.name}`.quiet().nothrow();
	}
}

export class Job {
	frames: Frame[] = [];
	#news: (() => void)[] = [];
	#serial = 0;
	#p;
	constructor(readonly on: Computer, readonly id: string, readonly tools: Tool[] = []) {
		this.#p = on.omp(["--mode", "rpc-ui", "--model", "spike/scripted", "--session-dir", on.sessions, "--session-id", id, "--config", `${on.home}/job.yml`, "--no-extensions", "--no-skills", "--no-rules"]);
		void this.#read();
	}
	static async start(on: Computer, id: string, tools: Tool[] = []) {
		await on.put(`${on.home}/job.yml`, Buffer.from(JSON.stringify({ dev: { autoqa: false }, task: { crossInstance: false }, tools: { approvalMode: "yolo" } })));
		const job = new Job(on, id, tools);
		await job.wait(0, "ready", f => f.type === "ready", 60);
		if (tools.length) await job.call("set_host_tools", { tools: tools.map(({ run: _, ...t }) => ({ ...t, loadMode: "essential" })) });
		return job;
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
				if (f.type === "host_tool_call") {
					const tool = this.tools.find(t => t.name === f.toolName)!;
					this.send({ type: "host_tool_result", id: f.id, result: { content: [{ type: "text", text: tool.run(f.arguments) }] } });
				}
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
	async call(type: string, body: Frame = {}): Promise<any> {
		const id = `r${++this.#serial}`;
		const from = this.frames.length;
		this.send({ id, type, ...body });
		const answer = await this.wait(from, `answer to ${type}`, f => f.type === "response" && f.id === id);
		if (!answer.success) throw new Error(`${type}: ${answer.error}`);
		return answer.data;
	}
	async run(message: string, images?: object[]) {
		const from = this.frames.length;
		await this.call("prompt", { message, images });
		await this.wait(from, "end of the work", f => f.type === "session_settled", 60);
	}
	async messages(): Promise<{ role: string; text: string; raw: string }[]> {
		const { messages } = await this.call("get_messages");
		return messages.map((m: any) => ({
			role: m.customType ?? m.role,
			text: typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join("\n"),
			raw: JSON.stringify(m),
		}));
	}
	async close() {
		this.#p.stdin.end();
		await Promise.race([this.#p.exited, Bun.sleep(8000)]);
	}
}
