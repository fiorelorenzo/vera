/**
 * One process for each person who is using a model, with its own copy of every module of omp. The library is made for
 * one person and keeps what it knows where all of a process can reach it (conversations, sessions, connections), so a
 * process serves one person. A thread would not do: it shares the home, the environment and the connections.
 *
 * A place is started when its person asks, kept for a few idle minutes, and there are only so many: past that the
 * longest idle one ends to make room, and with none idle the next person waits in line.
 */
import { rmSync } from "node:fs";
import { cleanEnv, newHome } from "./home";

export type Limits = {
	/** Processes at once. Each takes about 70 MB. */
	most?: number;
	/** How long an idle one is kept. */
	idleMs?: number;
	/** How long a request waits for a place. */
	waitMs?: number;
};

/** How the processes are started: another entry, and variables, only in tests. */
export type Spawn = { entry?: string; env?: Record<string, string> };

/** A place held for one request. */
export type Held = {
	url: string;
	secret: string;
	/** Says the request is over. Only the first call counts. */
	done(): void;
};

/** A process that has not said where it listens by now does not start. */
const START_MS = 20_000;

type Place = {
	url: Promise<string>;
	secret: string;
	child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	/** Requests it is serving. */
	busy: number;
	/** Since when it serves none. */
	since: number;
	expiry?: Timer | undefined;
};

type Waiting = { person: string; let: (place: Place) => void };

export class People {
	#places = new Map<string, Place>();
	#line: Waiting[] = [];
	#spawn: Spawn & { door: string };
	#limits: Required<Limits>;

	constructor(spawn: Spawn & { door: string }, limits: Limits = {}) {
		this.#spawn = spawn;
		this.#limits = { most: 32, idleMs: 5 * 60_000, waitMs: 30_000, ...limits };
	}

	/** The processes there are now. */
	get size(): number {
		return this.#places.size;
	}

	/** The place of `person`, held until `done`. Nothing when none came free in time or it did not start. */
	async take(person: string, signal: AbortSignal): Promise<Held | undefined> {
		const place = this.#enter(person) ?? (await this.#wait(person, signal));
		if (!place) return;
		let over = false;
		const done = () => {
			if (over) return;
			over = true;
			this.#leave(person, place);
		};
		try {
			return { url: await place.url, secret: place.secret, done };
		} catch (error) {
			process.stderr.write(`a person's process did not start: ${error instanceof Error ? error.message : error}\n`);
			place.child.kill();
			done();
			return;
		}
	}

	close(): void {
		for (const place of this.#places.values()) {
			clearTimeout(place.expiry);
			place.child.kill();
		}
		this.#places.clear();
	}

	/** The place of a person, now, if they have one or there is room for one. */
	#enter(person: string): Place | undefined {
		let place = this.#places.get(person);
		if (!place) {
			// Whoever is in line goes first.
			if (this.#line.length || !this.#room()) return;
			place = this.#start(person);
		}
		return this.#hold(place);
	}

	#hold(place: Place): Place {
		clearTimeout(place.expiry);
		place.busy++;
		return place;
	}

	#room(): boolean {
		if (this.#places.size < this.#limits.most) return true;
		const idle = [...this.#places].filter(([, place]) => !place.busy).sort(([, a], [, b]) => a.since - b.since)[0];
		if (!idle) return false;
		this.#end(...idle);
		return true;
	}

	async #wait(person: string, signal: AbortSignal): Promise<Place | undefined> {
		const { promise, resolve } = Promise.withResolvers<Place | undefined>();
		const waiting: Waiting = { person, let: resolve };
		this.#line.push(waiting);
		const give = () => {
			const at = this.#line.indexOf(waiting);
			if (at >= 0) this.#line.splice(at, 1);
			resolve(undefined);
		};
		const timer = setTimeout(give, this.#limits.waitMs);
		signal.addEventListener("abort", give, { once: true });
		const place = await promise;
		clearTimeout(timer);
		signal.removeEventListener("abort", give);
		return place;
	}

	/** Lets in whoever waits, in order, as far as there is room. */
	#next(): void {
		while (this.#line.length) {
			const { person } = this.#line[0]!;
			let place = this.#places.get(person);
			if (!place) {
				if (!this.#room()) return;
				place = this.#start(person);
			}
			this.#line.shift()!.let(this.#hold(place));
		}
	}

	#leave(person: string, place: Place): void {
		if (--place.busy || this.#places.get(person) !== place) return;
		place.since = performance.now();
		place.expiry = setTimeout(() => {
			this.#end(person, place);
			this.#next();
		}, this.#limits.idleMs);
		this.#next();
	}

	#end(person: string, place: Place): void {
		clearTimeout(place.expiry);
		this.#places.delete(person);
		place.child.kill();
	}

	#start(person: string): Place {
		const home = newHome("person");
		const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
		const child = Bun.spawn([process.execPath, this.#spawn.entry ?? `${import.meta.dir}/person-main.ts`], {
			cwd: home,
			env: cleanEnv(home, { ...this.#spawn.env, VERA_DOOR: this.#spawn.door, VERA_PERSON_SECRET: secret }),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		const started = Promise.withResolvers<string>();
		const late = setTimeout(() => started.reject(new Error("it took too long")), START_MS);
		void (async () => {
			let rest = "";
			// Read to the end, so that what omp prints never fills the pipe; only the port is looked for.
			for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
				if (rest.length > 65_536) rest = "";
				rest += chunk;
				const port = /^\{"port":(\d+)\}$/m.exec(rest)?.[1];
				if (port) started.resolve(`http://127.0.0.1:${port}`);
			}
		})();
		const place: Place = { url: started.promise, secret, child, busy: 0, since: 0 };
		// Seen by `take`, which awaits it; not a rejection nobody holds.
		started.promise.catch(() => {}).finally(() => clearTimeout(late));
		this.#places.set(person, place);
		void child.exited.then(() => {
			started.reject(new Error("it stopped"));
			if (this.#places.get(person) === place) {
				clearTimeout(place.expiry);
				this.#places.delete(person);
				this.#next();
			}
			rmSync(home, { recursive: true, force: true });
		});
		return place;
	}
}
