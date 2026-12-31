/** What the server keeps of a job: its conversation, its blobs, its changed files, and what it did outside. */
import { mkdirSync } from "node:fs";
import type { Computer } from "./computer";

const sha = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
export type Saved = { bytes: number; ms: number; tree: string; whole: boolean };

export class Safe {
	log = new Uint8Array();
	logName = "";
	files = new Map<string, Uint8Array>();
	blobs = new Map<string, Uint8Array>();
	#stamps = new Map<string, string>();
	bundle?: Uint8Array;
	tree = "";
	constructor(readonly id: string, readonly base: string) {}

	/** Copies only what is new since the last time. The conversation goes first, so the files are never older than it. */
	async save(from: Computer): Promise<Saved> {
		const at = performance.now();
		let bytes = 0;
		let whole = false;
		const name = await from.sh(`cd ${from.sessions} && ls | grep '${this.id}.jsonl$'`);
		const known = this.log.length;
		// omp appends, and sometimes rewrites the file: the start is compared before taking only the tail.
		const [size, head] = (await from.sh(`cd ${from.sessions} && stat -c %s '${name}' && head -c ${known} '${name}' | sha256sum | cut -c1-64`)).split("\n");
		if (Number(size) !== known || head !== sha(this.log)) {
			whole = known === 0 || head !== sha(this.log);
			const tail = await from.bytes(`tail -c +${whole ? 1 : known + 1} '${from.sessions}/${name}'`);
			// The last line may be half written.
			const full = tail.subarray(0, tail.lastIndexOf(10) + 1);
			this.log = whole ? full : Buffer.concat([this.log, full]);
			bytes += Bun.gzipSync(full).length;
		}
		this.logName = name;
		for (const [root, into] of [[`${from.sessions}/${name.slice(0, -6)}`, this.files], [`${from.agent}/blobs`, this.blobs]] as const) {
			const list = await from.sh(`[ -d '${root}' ] && cd '${root}' && find . -type f -printf '%P\\t%s-%T@\\n' || true`);
			for (const line of list.split("\n").filter(Boolean)) {
				const [path, stamp] = line.split("\t");
				if (this.#stamps.get(`${from.name}${root}/${path}`) === stamp) continue;
				const data = await from.bytes(`cat '${root}/${path}'`);
				into.set(path, data);
				this.#stamps.set(`${from.name}${root}/${path}`, stamp);
				bytes += data.length;
			}
		}
		const tree = await snapshot(from);
		if (tree !== this.tree) {
			this.bundle = await from.bytes(`cd ${from.project} && git bundle create -q - refs/vera/save ^${this.base}`);
			this.tree = tree;
			bytes += this.bundle.length;
		}
		return { bytes, ms: Math.round(performance.now() - at), tree, whole };
	}

	/** Tools that were running at the last save: called, with no result. omp drops them in silence. */
	cut() {
		const open = new Map<string, string>();
		for (const line of new TextDecoder().decode(this.log).split("\n").slice(1)) {
			if (!line.startsWith("{")) continue;
			const { message } = JSON.parse(line);
			if (message?.role === "toolResult") open.delete(message.toolCallId);
			if (message?.role === "assistant") for (const part of message.content) if (part.type === "toolCall") open.set(part.id, `${part.name} ${JSON.stringify(part.arguments)}`);
		}
		return [...open.values()];
	}

	async restore(to: Computer) {
		const at = performance.now();
		await to.put(`${to.sessions}/${this.logName}`, this.log);
		for (const [path, data] of this.files) await to.put(`${to.sessions}/${this.logName.slice(0, -6)}/${path}`, data);
		for (const [path, data] of this.blobs) await to.put(`${to.agent}/blobs/${path}`, data);
		if (this.bundle) {
			await to.put(`${to.home}/save.bundle`, this.bundle);
			await to.sh(`cd ${to.project} && git fetch -q ${to.home}/save.bundle +refs/vera/save:refs/vera/save && git read-tree --reset -u refs/vera/save && git reset -q`);
		}
		return Math.round(performance.now() - at);
	}
}

/** The files as they are now, new ones included, as a commit nobody sees. The person's own staging is not touched. */
export async function snapshot(on: Computer) {
	return on.sh(`cd ${on.project} && export GIT_INDEX_FILE=.git/vera-index GIT_AUTHOR_NAME=job GIT_AUTHOR_EMAIL=job@example.com GIT_COMMITTER_NAME=job GIT_COMMITTER_EMAIL=job@example.com
[ -f $GIT_INDEX_FILE ] || cp .git/index $GIT_INDEX_FILE
git add -A && T=$(git write-tree) && git update-ref refs/vera/save $(git commit-tree $T -p HEAD -m save) && echo $T`);
}

/** Things done outside the computer. Written before doing them, so a job that comes back can be told. */
export class Outside {
	done: { key: string; to: string; text: string }[] = [];
	/** Who already received something the job does not remember. Other words do not make it another message. */
	#held = new Set<string>();
	act(to: string, text: string) {
		const key = sha(Buffer.from(`${to}\n${text}`));
		if (this.#held.has(to)) return `Not sent: this job already wrote to ${to} just before it changed computer. The person has to confirm.`;
		if (this.done.some(d => d.key === key)) return `Not sent: the same message was already sent by this job. Ask the person before sending it again.`;
		this.done.push({ key, to, text });
		return `Sent. Receipt ${key.slice(0, 16)}.`;
	}
	/** What the job did and does not remember. Everything else for the same people waits for the person. */
	resume(log: Uint8Array) {
		const text = new TextDecoder().decode(log);
		const missing = this.done.filter(d => !text.includes(d.key.slice(0, 16)));
		for (const d of missing) this.#held.add(d.to);
		return missing;
	}
	confirm(to: string) {
		this.#held.delete(to);
	}
}

/** Copies a folder ahead of time, file by file, at a given speed. What arrived stays, so it can stop at any point. */
export class Ahead {
	have = new Map<string, number>();
	stop = false;
	async copy(from: Computer, folder: string, megabits: number) {
		mkdirSync(process.env.TMPDIR ?? "/tmp", { recursive: true });
		const list = (await from.sh(`cd ${folder} && find . -type f -printf '%P\\t%s\\n'`)).split("\n").map(l => l.split("\t"));
		const at = performance.now();
		let sent = 0;
		for (const [path, size] of list) {
			if (this.stop) break;
			if (this.have.get(path) === Number(size)) continue;
			// A sleeping computer either never answers or refuses at once.
			const read = from.bytes(`cat '${folder}/${path}'`).catch(() => null);
			const data = await Promise.race([read, Bun.sleep(3000).then(() => null)]);
			if (!data) break;
			sent += data.length;
			await Bun.sleep(Math.max(0, (sent * 8) / (megabits * 1000) - (performance.now() - at)));
			this.have.set(path, data.length);
		}
		return { sent, files: this.have.size, of: list.length, ms: Math.round(performance.now() - at) };
	}
}
