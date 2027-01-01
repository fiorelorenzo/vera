/** One Chromium in a container of its own, with a window on a virtual screen. Only the process that started it can speak to it. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { Vault } from "./vault";

export const IMAGE = "vera-next-sealed";
/** Like a sleep, without keeping the process alive when it is all that is left. */
const within = <T>(ms: number, what: Promise<T>) => Promise.race([what, new Promise<false>(done => setTimeout(done, ms, false).unref())]);
export const docker = (...args: string[]) => Bun.spawnSync(["docker", ...args]).stdout.toString().trim();
type Heard = (method: string, params: any, session: string) => void;

/** The channel to the browser is dead: nothing asked through it will be answered, not even how it is. */
export class Silent extends Error {}
/** The browser answers, but not this: the page it was asked of has most likely changed under the question. */
export class Unanswered extends Error {
	constructor(method: string) {
		super(`the browser did not answer ${method}`);
	}
}
export class OutOfMemory extends Error {
	constructor() {
		super("the page ran out of memory");
	}
}
/**
 * The page went elsewhere under a question. Chromium sometimes sends neither answer nor error for one asked of a page
 * that had only just arrived and then left for another site.
 */
export class Left extends Error {
	constructor(method: string) {
		super(`the page left before answering ${method}`);
	}
}
/** How long after a new page has arrived an answer about the one before is still waited for. */
const LATE = 2000;
/** While something waits the browser is asked how it is, this often; after this many without an answer it is gone. */
const BEAT = 3000, MISSED = 6;

/** Every question has an end. */
export class Cdp {
	#id = 0;
	#waiting = new Map<number, { method: string; session: string; until: number; done(v: any): void; fail(e: Error): void }>();
	#listening = new Set<Heard>();
	#gone: Error | undefined;
	#beating: Timer | undefined;
	#missed = 0;
	/** Before its first answer the browser is still starting, and silence says nothing. */
	#answered = false;
	#ending = Promise.withResolvers<Error>();
	/** Whether the browser was short of memory: then that, and not the silence, is what happened. */
	short: () => boolean = () => false;
	/** Why the channel is no more, once it is not. */
	get dead() {
		return this.#gone;
	}
	/** Settles, with why, when the channel is no more. */
	readonly ended = this.#ending.promise;
	constructor(readonly write: (message: string) => Promise<unknown>) {}
	/** Writing to a browser that has gone ends the channel, as not hearing from it does. It never reaches the program. */
	#put(message: object) {
		this.write(JSON.stringify(message)).catch(() => this.end());
	}
	/** Nothing in here may throw: it would end the reading, and every later question would wait for its time. */
	receive(message: string) {
		let m: any;
		try {
			m = JSON.parse(message);
		} catch {
			return console.error(`an unreadable message of ${message.length} characters from the browser`);
		}
		if (!m.id) {
			// Only the page's own: a frame inside it has a parent.
			if (m.method === "Page.frameNavigated" && !m.params.frame.parentId) this.#leave(m.sessionId);
			// A page that died answers nothing ever again: everybody is told now, not when their time is up.
			if (m.method === "Inspector.targetCrashed" || m.method === "Target.targetCrashed") return this.end(new Error("the page crashed"));
			for (const heard of this.#listening) {
				try {
					heard(m.method, m.params, m.sessionId ?? "");
				} catch (e) {
					console.error(`${m.method} could not be followed: ${(e as Error).message}`);
				}
			}
			return;
		}
		this.#answered = true;
		this.#missed = 0;
		const w = this.#waiting.get(m.id);
		this.#waiting.delete(m.id);
		if (!this.#waiting.size) this.#quiet();
		m.error ? w?.fail(new Error(m.error.message)) : w?.done(m.result);
	}
	end(why: Error = new Error("the browser is gone")) {
		this.#gone ??= this.short() ? new OutOfMemory() : why;
		this.#quiet();
		for (const w of this.#waiting.values()) w.fail(this.#gone);
		this.#waiting.clear();
		this.#ending.resolve(this.#gone);
	}
	listen(heard: Heard) {
		this.#listening.add(heard);
		return () => void this.#listening.delete(heard);
	}
	/** Whatever was asked of the page before this one and is still open a moment later will stay open. */
	#leave(session: string) {
		const before = this.#id;
		setTimeout(() => {
			for (const [id, w] of this.#waiting) if (id <= before && w.session === session) this.#waiting.delete(id), w.fail(new Left(w.method));
			if (!this.#waiting.size) this.#quiet();
		}, LATE).unref();
	}
	#quiet() {
		clearInterval(this.#beating);
		this.#beating = undefined;
		this.#missed = 0;
	}
	#beat() {
		if (this.#answered && ++this.#missed > MISSED) return this.end(new Silent("the browser stopped answering"));
		const now = Date.now();
		for (const [id, w] of this.#waiting) {
			if (now <= w.until) continue;
			if (this.short()) return this.end(new OutOfMemory());
			this.#waiting.delete(id), w.fail(new Unanswered(w.method));
		}
		if (!this.#waiting.size) return this.#quiet();
		// Its answer is nobody's: that it came is all that matters.
		this.#put({ id: ++this.#id, method: "Browser.getVersion" });
	}
	send(method: string, params: object = {}, session = "", longest = 20_000): Promise<any> {
		if (this.#gone) return Promise.reject(this.#gone);
		const id = ++this.#id;
		return new Promise((done, fail) => {
			this.#waiting.set(id, { method, session, until: Date.now() + longest, done, fail });
			this.#beating ??= setInterval(() => this.#beat(), BEAT);
			this.#put({ id, method, params, ...(session && { sessionId: session }) });
		});
	}
}

/** Chromium's folder without what is only speed, or what tells what a person did. */
const LEFT_OUT = ["Singleton*", "*Cache*", "History*", "Web Data*", "Login Data*", "Sessions", "Top Sites*", "Favicons*", "Shortcuts*", "Visited Links", "Network Action Predictor*", "Safe Browsing*", "component_crx_cache", "optimization_guide*", "segmentation_platform", "BrowserMetrics*", "Crashpad"];
function pack(profile: string) {
	const out = Bun.spawnSync(["tar", "-C", profile, ...LEFT_OUT.map(p => `--exclude=${p}`), "-cf", "-", "."]);
	if (!out.success) throw new Error("the folder could not be packed");
	return out.stdout;
}

const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
/**
 * An image built before `gate.ts` changed would run the browser with an older gate, or none. So the Dockerfile has a label
 * that is the hash of what goes in the image, and an image with another one is not used.
 */
export function checkImage(image = IMAGE) {
	const hash = createHash("sha256");
	for (const file of ["Dockerfile", "inside.ts", "gate.ts"]) hash.update(read(file).replace(/^LABEL .*$/m, ""));
	const now = hash.digest("hex").slice(0, 12);
	if (!read("Dockerfile").includes(`LABEL vera.sealed="${now}"`)) throw new Error(`The files of the image changed: write LABEL vera.sealed="${now}" in the Dockerfile and build it again.`);
	if (docker("image", "inspect", "-f", '{{ index .Config.Labels "vera.sealed" }}', image) !== now) throw new Error(`The image is not built from these files: docker build -t ${IMAGE} .`);
}

/**
 * How much memory a browser may take, in GB, and how much when that was not enough. Without swap: what it holds is
 * never written on disk.
 */
export const LIMIT = 2, MORE = 3;
export const room = new AsyncLocalStorage<number>();
/** A step whose browser died of silence or for want of memory is done again, once: the second time with more room. */
export const again = <T>(step: () => Promise<T>) =>
	step().catch(e => {
		if (e instanceof OutOfMemory && room.getStore() !== MORE) {
			console.log(`${e.message}: trying again with ${MORE} GB`);
			return room.run(MORE, step);
		}
		if (!(e instanceof Silent)) throw e;
		console.log(`starting the browser again: ${e.message}`);
		return step();
	});

/** What the system counts for a container. `hit`: times it was held back at its limit; `reread`: pages of programs read from disk again. */
export type Memory = { killed: number; hit: number; reread: number; held: number; peak: number };

/**
 * No room, before the kernel has to kill anybody: held against its limit with nowhere to put anything, a browser throws
 * its own programs away and reads them again, and answers nobody while it does. `before` is some seconds older.
 */
export const starved = (before: Memory, now: Memory, gb: number) => now.held > 0.92 * gb * 2 ** 30 && now.hit > before.hit && now.reread - before.reread > 50_000;

function memoryOf(name: string) {
	const folder = `/sys/fs/cgroup/system.slice/docker-${docker("inspect", "-f", "{{.Id}}", name)}.scope`;
	const read = (file: string) => {
		try {
			return readFileSync(`${folder}/${file}`, "utf8");
		} catch {
			return "";
		}
	};
	const line = (text: string, key: string) => Number(text.match(new RegExp(`^${key} (\\d+)`, "m"))?.[1] ?? 0);
	let seen: Memory = { killed: 0, hit: 0, reread: 0, held: 0, peak: 0 };
	// The folder goes with the container: what was read last is kept.
	return () => {
		const peak = Number(read("memory.peak"));
		const events = read("memory.events");
		if (peak) seen = { killed: line(events, "oom_kill"), hit: line(events, "max") + line(events, "high"), reread: line(read("memory.stat"), "workingset_refault_file"), held: Number(read("memory.current")), peak };
		return seen;
	};
}

/** The attempt a browser is opened for: once given up, its browsers close and it opens no other. */
export const attempt = new AsyncLocalStorage<AbortSignal>();

/**
 * Starts the browser. There is one at a time for a vault: whoever asks second waits. Its folder is in memory and lives
 * no longer than its turn. `url` says where it is going: the invented sites of the checks are on this computer, and
 * only for them one port of it opens. `folder` is a sealed site's own, taken out of the vault.
 */
export async function openBox(vault: Vault, url: string, { folder, headless = false }: { folder?: Buffer | undefined; headless?: boolean } = {}) {
	checkImage();
	const gb = room.getStore() ?? LIMIT;
	const given = attempt.getStore();
	given?.throwIfAborted();
	const release = await vault.hold("browser");
	if (given?.aborted) release(), given.throwIfAborted();
	const name = `${vault.containers}${randomBytes(4).toString("hex")}`;
	let profile = "";
	const kill = () => {
		docker("rm", "-f", name);
		rmSync(profile, { recursive: true, force: true });
	};
	let child: Bun.Subprocess<"pipe", "pipe", "pipe">, cdp: Cdp;
	try {
		profile = vault.scratch();
		if (folder && !Bun.spawnSync(["tar", "-C", profile, "-xf", "-"], { stdin: folder }).success) throw new Error("the folder could not be opened");
		const { hostname, port: there } = new URL(url);
		const invented = hostname.endsWith(".localhost") ? Number(there) : 0;
		const own = Object.values(networkInterfaces()).flatMap(all => all?.map(a => a.address.split("%")[0]!) ?? []);
		const flags = ["--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-features=BackForwardCache", "--password-store=basic", "--hide-scrollbars", "--window-size=500,900", "--lang=it-IT", "--accept-lang=it-IT,it,en-US,en", ...(headless ? ["--headless=new"] : [])];
		// Everything goes through the gate, this computer's own names too; nothing may go around it.
		flags.push("--proxy-bypass-list=<-loopback>", "--disable-quic");
		// Nothing of what goes through is written down by Docker: it would be the whole access of a site.
		const run = ["run", "-i", "--rm", "--init", "--log-driver", "none", "--name", name, "--memory", `${gb}g`, "--memory-swap", `${gb}g`, "--shm-size", "256m", "--network", invented ? "host" : "bridge"];
		// Chromium's own walls between pages need the first; the rest takes away what nothing here needs.
		run.push("--security-opt", "seccomp=unconfined", "--security-opt", "no-new-privileges", "--cap-drop", "ALL");
		// The home is /tmp: a file a page gives to download stays in memory, and so does the memory of a crash.
		run.push("--user", `${process.getuid!()}:${process.getgid!()}`, "--tmpfs", "/tmp:mode=1777", "--ulimit", "core=0", "-e", "HOME=/tmp", "-e", "LANG=it_IT.UTF-8", "-e", "TZ=Europe/Rome", "-v", `${process.execPath}:/usr/local/bin/bun:ro`, "-v", `${profile}:/profile`);
		child = Bun.spawn(["docker", ...run, IMAGE, invented ? "0" : "9222", String(invented), own.join(","), ...flags], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	} catch (e) {
		kill();
		release();
		throw e;
	}
	const { stdin, stdout, stderr, exited } = child;
	// What Docker and our own program inside say when they fail. Chromium's own words are thrown away: they hold addresses.
	let complaint = "";
	void (async () => {
		for await (const chunk of stderr) complaint = (complaint + new TextDecoder().decode(chunk)).slice(-600);
	})().catch(() => {});
	cdp = new Cdp(async message => {
		await stdin.write(`${message}\0`);
		await stdin.flush();
	});
	void (async () => {
		const text = new TextDecoder();
		let pieces: string[] = [];
		for await (const chunk of stdout) {
			const [first, ...others] = text.decode(chunk, { stream: true }).split("\0");
			pieces.push(first!);
			for (const next of others) {
				cdp.receive(pieces.join(""));
				pieces = [next];
			}
		}
		cdp.end();
	})().catch(e => cdp.end(new Silent(`the answers of the browser could not be read: ${e.message}`)));
	process.on("exit", kill);
	let closed = false;
	/** With `keep`, gives back the folder as the browser left it. */
	const close = async (keep = false) => {
		if (closed) return;
		closed = true;
		given?.removeEventListener("abort", abandon);
		clearInterval(watch);
		const { peak } = memory();
		if (peak) console.log(`a browser closed, it held at most ${Math.round(peak / 2 ** 20)} MB of ${gb} GB`);
		try {
			// Asked to close, Chromium writes what it keeps before it goes. With nothing to keep it is only taken away.
			if (keep) await within(3000, cdp.send("Browser.close").catch(() => {}));
			if (!keep || (await within(8000, exited)) === false) docker("rm", "-f", name);
			await exited;
			return keep ? pack(profile) : undefined;
		} finally {
			process.off("exit", kill);
			rmSync(profile, { recursive: true, force: true });
			release();
		}
	};
	let memory = (): Memory => ({ killed: 0, hit: 0, reread: 0, held: 0, peak: 0 });
	let watch: Timer | undefined;
	const abandon = () => void close().catch(e => console.error(`closing the browser: ${e.message}`));
	given?.addEventListener("abort", abandon);
	const started = await cdp.send("Browser.getVersion", {}, "", 60_000).then(() => true, () => false);
	if (!started) {
		await close();
		given?.throwIfAborted();
		throw new Silent(`the browser did not start ${complaint}`);
	}
	memory = memoryOf(name);
	// The last five seconds.
	const lately: Memory[] = [memory()];
	// Killed for want of memory, starved, or silent while held at the limit: all the same to who waits.
	cdp.short = () => {
		const m = memory();
		return m.killed > 0 || starved(lately[0]!, m, gb) || (m.hit > 0 && m.held > 0.95 * gb * 2 ** 30);
	};
	watch = setInterval(() => {
		const m = memory();
		if (m.killed || starved(lately[0]!, m, gb)) cdp.end(new OutOfMemory());
		if (lately.push(m) > 10) lately.shift();
	}, 500);
	watch.unref();
	// So that a page that crashes is announced.
	await cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
	return { name, cdp, close, memory };
}
export type Box = Awaited<ReturnType<typeof openBox>>;

/** What a process that was killed may have left: a browser, and its folder with a sign-in in it. */
export async function tidy(vault: Vault) {
	const release = await vault.hold("browser");
	try {
		const left = docker("ps", "-aq", "--filter", `name=${vault.containers}`).split("\n").filter(Boolean);
		if (left.length) docker("rm", "-f", ...left);
		rmSync(vault.ram, { recursive: true, force: true });
	} finally {
		release();
	}
}
