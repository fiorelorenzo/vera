/**
 * One process for each model account that is being used, with its own copy of every module of omp. The library is made
 * for one person with one account of a provider, and keeps what it knows where all of a process can reach it
 * (conversations, sessions, connections), so a process serves one account. A thread would not do: it shares the home,
 * the environment and the connections.
 *
 * A place is started when its account is asked for, and kept for a few idle minutes. There are only so many, and only
 * so many of one person: past that the longest idle one ends to make room, and with none idle the request waits.
 */
import { rmSync } from "node:fs";
import times from "../times.json";
import { cleanEnv, newHome } from "./home";

export type Limits = {
	/** Processes at once. Each takes about 75 MB. */
	most?: number;
	/** Processes at once for the accounts of one person. */
	ofOnePerson?: number;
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

type Place = {
	person: string;
	url: Promise<string>;
	secret: string;
	child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	/** Requests it is serving. */
	busy: number;
	/** Since when it serves none. */
	since: number;
	expiry?: Timer | undefined;
};

type Waiting = { account: string; person: string; let: (place: Place) => void };

export class Places {
	/** By account. */
	#places = new Map<string, Place>();
	#line: Waiting[] = [];
	#spawn: Spawn & { door: string };
	#limits: Required<Limits>;

	constructor(spawn: Spawn & { door: string }, limits: Limits = {}) {
		this.#spawn = spawn;
		this.#limits = { most: 32, ofOnePerson: 4, idleMs: 5 * 60_000, waitMs: times.placeWaitMs, ...limits };
	}

	/** The processes there are now. */
	get size(): number {
		return this.#places.size;
	}

	/**
	 * The place of an account of `person`, held until `done`. Nothing when none came free in time, the caller gave up
	 * waiting, or it did not start.
	 */
	async take(account: string, person: string, signal: AbortSignal): Promise<Held | undefined> {
		const place = await this.#wait(account, person, signal);
		if (!place) return;
		let over = false;
		const done = () => {
			if (over) return;
			over = true;
			this.#leave(account, place);
		};
		try {
			return { url: await place.url, secret: place.secret, done };
		} catch (error) {
			process.stderr.write(`an account's process did not start: ${error instanceof Error ? error.message : error}\n`);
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

	/** Gets in line, and gets in at once when nothing is in the way. */
	async #wait(account: string, person: string, signal: AbortSignal): Promise<Place | undefined> {
		const { promise, resolve } = Promise.withResolvers<Place | undefined>();
		const waiting: Waiting = { account, person, let: resolve };
		this.#line.push(waiting);
		this.#next();
		// Let in already: no one to give up on.
		if (!this.#line.includes(waiting)) return promise;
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

	/** Lets in whoever waits, in order, as far as there is room. One who has too many of their own holds up nobody. */
	#next(): void {
		for (let at = 0; at < this.#line.length; ) {
			const { account, person, let: letIn } = this.#line[at]!;
			const place = this.#places.get(account) ?? (this.#room(person) ? this.#start(account, person) : undefined);
			if (!place) {
				at++;
				continue;
			}
			this.#line.splice(at, 1);
			clearTimeout(place.expiry);
			place.busy++;
			letIn(place);
		}
	}

	/** Whether one more process for `person` may start, ending an idle one where that makes the room. */
	#room(person: string): boolean {
		const places = [...this.#places];
		const theirs = places.filter(([, place]) => place.person === person);
		const full = theirs.length >= this.#limits.ofOnePerson;
		if (!full && places.length < this.#limits.most) return true;
		const idle = (full ? theirs : places)
			.filter(([, place]) => !place.busy)
			.sort(([, a], [, b]) => a.since - b.since)[0];
		if (!idle) return false;
		this.#end(...idle);
		return true;
	}

	#leave(account: string, place: Place): void {
		if (--place.busy || this.#places.get(account) !== place) return;
		place.since = performance.now();
		place.expiry = setTimeout(() => {
			this.#end(account, place);
			this.#next();
		}, this.#limits.idleMs);
		this.#next();
	}

	#end(account: string, place: Place): void {
		clearTimeout(place.expiry);
		this.#places.delete(account);
		place.child.kill();
	}

	#start(account: string, person: string): Place {
		const home = newHome("place");
		const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
		const child = Bun.spawn([process.execPath, this.#spawn.entry ?? `${import.meta.dir}/place-main.ts`], {
			cwd: home,
			env: cleanEnv(home, { ...this.#spawn.env, VERA_DOOR: this.#spawn.door, VERA_PLACE_SECRET: secret }),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		const started = Promise.withResolvers<string>();
		const late = setTimeout(() => started.reject(new Error("it took too long")), times.startMs);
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
		const place: Place = { person, url: started.promise, secret, child, busy: 0, since: 0 };
		// Seen by `take`, which awaits it; not a rejection nobody holds.
		started.promise.catch(() => {}).finally(() => clearTimeout(late));
		this.#places.set(account, place);
		void child.exited.then(() => {
			started.reject(new Error("it stopped"));
			if (this.#places.get(account) === place) {
				clearTimeout(place.expiry);
				this.#places.delete(account);
				this.#next();
			}
			rmSync(home, { recursive: true, force: true });
		});
		return place;
	}
}
