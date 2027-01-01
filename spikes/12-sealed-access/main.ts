/** Every check, on invented sites, in a vault of its own. `docker build -t vera-next-sealed . && bun main.ts`; a word runs one check. */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkImage, IMAGE, openBox, room, starved } from "./box";
import { signIn } from "./connect";
import { daily } from "./daily";
import { Hand } from "./hand";
import { work } from "./job";
import { check, inSpace, load } from "./open";
import { secrets, type Site, smallest, type State } from "./packet";
import { Browser, type Phone } from "./phone";
import { allowed } from "./gate";
import { invented, PERSON } from "./invented";
import { screen } from "./relay";
import { newSpace, Page, VIEW } from "./space";
import { Vault } from "./vault";

const scratch = mkdtempSync(join(tmpdir(), "sealed-checks-"));
process.env.VERA_SEALED_HOME = join(scratch, "vault");
process.env.VERA_SEALED_KEYS = join(scratch, "keys");
const vault = new Vault();
const world = invented();
const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
/** Everything the checks and the page print, and every value of every packet: none of the second may be in the first. */
const printed: string[] = [];
const values = new Set<string>([PERSON.password]);
for (const out of ["log", "error"] as const) {
	const real = console[out];
	console[out] = (...what: unknown[]) => (printed.push(what.join(" ")), real(...what));
}

const who = "luca";
/** An address of an invented site where nothing listens. */
const silentSite = (id: string): Site => {
	const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const url = `https://${id}.localhost:${free.port}/`;
	free.stop(true);
	return { id, name: id, url, domains: [`${id}.localhost`] };
};
const within = <T>(ms: number, what: Promise<T>) => Promise.race([what, new Promise<never>((_, fail) => setTimeout(fail, ms, new Error("still waiting")).unref())]);
/** The person at the sign-in page: here a script writes, where they use their fingers. */
async function types(page: Page) {
	const hand = await Hand.start(page, "", { cookies: [], stores: {} }, VIEW);
	await hand.run("browser_do", { steps: [{ do: "write", at: "Email", text: PERSON.email }, { do: "write", at: "Password", text: PERSON.password }, { do: "click", at: "Accedi" }] });
	await Bun.sleep(1500);
	hand.stop();
}
function learn(site: string) {
	const packet = load(vault, who, site);
	if (packet) secrets(packet.state, values);
	return packet!;
}
async function connect(id: string, meanwhile?: (page: Page) => Promise<void>) {
	const signing = await signIn(vault, who, world.site(id));
	await types(signing.page);
	await meanwhile?.(signing.page);
	const got = await signing.finish();
	need(!("stay" in got), `${id}: ${JSON.stringify(got)}`);
	learn(id);
	return got as Exclude<typeof got, { stay: string }>;
}
const connected = async (id: string) => void (vault.meta(who, id)?.connected || (await connect(id)));
const texts = async (hand: Hand, tool: "browser_look" | "browser_do", args: object = {}) => (await hand.run(tool, args)).map(c => c.text ?? `picture ${c.data?.length}`).join("\n");
const mark = (id: string) =>
	work(vault, who, world.site(id), async hand => texts(hand, "browser_do", { steps: [{ do: "click", at: "Segna presenza" }] })).then(got => {
		learn(id);
		need(got.signed === true && got.result!.includes("Presenza segnata"), `${id}: a job could not use it: ${got.signed} ${got.result}`);
	});
/** Every file under a folder. */
const files = (folder: string): string[] => (existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(join(folder, e.name)) : [join(folder, e.name)])) : []);
const holding = (where: string[], what: Iterable<string>) => where.filter(f => [...what].some(v => readFileSync(f).includes(v)));

const EXPECTED: Record<string, string> = { session: "cookies", persistent: "cookies", prefixed: "cookies", embed: "cookies", local: "local", indexeddb: "idb", worker: "idb,workers", marks: "cookies", rotating: "cookies", shop: "cookies and the sign-in service", bound: "a folder" };

/** The person's page on a vault of its own, as a process apart. */
async function startPage(name: string, listed: (string | Site)[], { lose = "" } = {}) {
	const home = join(scratch, name), list = join(scratch, `${name}.json`);
	writeFileSync(list, JSON.stringify(listed.map(s => (typeof s === "string" ? world.site(s) : s))));
	const env = { ...process.env, VERA_SEALED_HOME: join(home, "vault"), VERA_SEALED_KEYS: join(home, "keys"), VERA_SEALED_SITES: list, VERA_SEALED_PORT: "0", VERA_SEALED_LOSE: lose };
	const server = Bun.spawn(["bun", ...(lose ? ["--preload", join(import.meta.dir, "fault.ts")] : []), join(import.meta.dir, "page.ts")], { env, stdout: "pipe", stderr: "pipe" });
	let output = "";
	const read = async (from: ReadableStream<Uint8Array>) => {
		for await (const chunk of from) output += new TextDecoder().decode(chunk);
	};
	const reading = Promise.all([read(server.stdout), read(server.stderr)]);
	const open = await Promise.race([server.exited.then(() => false), (async () => { while (!output.includes("The page is open")) await Bun.sleep(50); return true; })()]);
	const file = output.match(/address is in (\S+)/)?.[1] ?? "";
	const url = open ? readFileSync(file, "utf8").trim() : "";
	const origin = url && new URL(url).origin;
	/** As the page asks: a browser says where a request comes from. */
	const ask = async (what: string, body?: object, from: string | null = origin) => fetch(`${url}${what}`, body ? { method: "POST", headers: { "content-type": "application/json", ...(from && { origin: from }) }, body: JSON.stringify(body) } : { headers: from && from !== origin ? { origin: from } : {} });
	const state = async () => (await (await ask("api/state")).json()) as any;
	const until = async (phase: string, seconds = 60) => {
		for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(100)) {
			const now = await state();
			if (now.phase === phase) return now;
		}
		throw new Error(`the page never got to ${phase}: ${output}`);
	};
	const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
		server.kill(signal);
		await server.exited;
		await reading;
		printed.push(output);
	};
	return { server, env, home, url, file, ask, state, until, stop, vault: new Vault(env.VERA_SEALED_HOME, env.VERA_SEALED_KEYS), output: () => output };
}
/** Whether a screen is let in. */
const screenAt = (url: string, origin = new URL(url).origin) =>
	new Promise<WebSocket | null>(done => {
		const socket = new WebSocket(`${url.replace("http", "ws")}screen`, { headers: { origin } } as any);
		socket.onopen = () => done(socket);
		socket.onerror = socket.onclose = () => done(null);
	});
const running = (vault: Vault) => Bun.spawnSync(["docker", "ps", "-aq", "--filter", `name=${vault.containers}`]).stdout.toString().trim();

const checks: Record<string, () => Promise<string>> = {
	async "the address is new at every start, is not printed, and one screen at a time watches"() {
		const first = await startPage("address", ["local"]);
		const old = first.url;
		await first.stop();
		const page = await startPage("address", ["local"]);
		try {
			const code = new URL(page.url).pathname.split("/")[1]!;
			need(page.url !== old && !page.url.includes(new URL(old).pathname), "the same code after a restart");
			need((await fetch(`http://127.0.0.1:${new URL(page.url).port}${new URL(old).pathname}api/state`)).status === 404, "the old address still answers");
			need(!page.output().includes(code), "the address was printed");
			need((statSync(page.file).mode & 0o777) === 0o600, "others can read the file of the address");
			for (const from of ["http://evil.example", "null", null]) need((await page.ask("api/open", { site: "local" }, from)).status === 403, `a request from ${from} was obeyed`);
			need((await page.ask("api/state", undefined, "http://evil.example")).status === 403, "another site read the state");
			await page.ask("api/open", { site: "local" });
			await page.until("signing");
			need(!(await screenAt(page.url, "http://evil.example")), "a page of another site got the screen");
			const mine = await screenAt(page.url);
			need(mine, "the screen did not open");
			need(!(await screenAt(page.url)), "a second screen watches the same sign-in");
			mine!.close();
			return "a restart changes the code and the old address is not found; the address is in a file only this user reads; requests and screens from another origin are refused, and so is a second screen";
		} finally {
			await page.stop();
		}
	},
	async "a terminal that closes, or a killed process, leaves no sign-in behind"() {
		const vaultThere = new Vault(join(scratch, "hangup", "vault"), join(scratch, "hangup", "keys"));
		mkdirSync(join(vaultThere.ram, "left-behind"), { recursive: true, mode: 0o700 });
		writeFileSync(join(vaultThere.ram, "left-behind", "Cookies"), "of a process that was killed");
		const page = await startPage("hangup", ["local"]);
		need(!existsSync(join(vaultThere.ram, "left-behind")), "what a killed process left is still there");
		await page.ask("api/open", { site: "local" });
		await page.until("signing");
		await page.stop("SIGHUP");
		need(!running(page.vault), "the browser is still running");
		need(!existsSync(page.vault.ram) || !readdirSync(page.vault.ram).length, `its folder stayed: ${existsSync(page.vault.ram) && readdirSync(page.vault.ram)}`);
		return "hung up in the middle of a sign-in, the browser and its folder are gone; at the next start so is what a killed process left";
	},
	async "the browser writes nothing on disk and can do nothing as root"() {
		const box = await openBox(vault, world.site("session").url);
		try {
			const inside = (...command: string[]) => Bun.spawnSync(["docker", "exec", box.name, ...command]).stdout.toString();
			need(/^tmpfs \/tmp tmpfs/m.test(inside("cat", "/proc/mounts")), "/tmp, which is also the home, is on disk");
			need(/Max core file size\s+0\s+0/.test(inside("cat", "/proc/1/limits")), "a crash may write the memory on disk");
			const [host] = JSON.parse(Bun.spawnSync(["docker", "inspect", box.name]).stdout.toString());
			need(host.HostConfig.CapDrop?.includes("ALL") && host.HostConfig.SecurityOpt.includes("no-new-privileges"), `${host.HostConfig.CapDrop} ${host.HostConfig.SecurityOpt}`);
		} finally {
			await box.close();
		}
		return "home and /tmp are in memory, no core file, no capability, no new privileges";
	},
	async "nothing on this computer or on a private network is reached"() {
		const names: Record<string, string[]> = { "public.example": ["93.184.215.14"], "inside.example": ["10.1.2.3"], "tail.example": ["100.101.102.103"], "half.example": ["93.184.215.14", "192.168.1.1"], "own.example": ["203.0.113.7"] };
		const find = async (name: string) => (names[name] ?? []).map(address => ({ address }));
		const asked = (host: string, port = 443) => allowed(host, port, { invented: 5000, own: ["203.0.113.7"], find });
		need((await asked("public.example")) === "93.184.215.14" && (await asked("8.8.8.8")) === "8.8.8.8", "a public address is refused");
		for (const host of ["127.0.0.1", "0.0.0.0", "10.0.0.1", "172.17.0.1", "192.168.0.10", "169.254.169.254", "100.64.0.1", "100.127.255.254", "224.0.0.1", "[::1]", "[::]", "[fd7a:115c::1]", "[fe80::1]", "[::ffff:127.0.0.1]", "[::ffff:203.0.113.7]", "[::ffff:cb00:7107]", "[64:ff9b::a00:1]", "localhost", "a.localhost.", "inside.example", "tail.example", "half.example", "own.example", "203.0.113.7", "nowhere.example"]) need((await asked(host)) === null, `${host} opens`);
		need((await asked("a.localhost", 5000)) === "127.0.0.1" && (await asked("127.0.0.1", 5000)) === null, "the invented sites' port");
		// And from the browser: something listens on this computer, and a page tries every way to it.
		let hits = 0, packets = 0;
		const spy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r, s) => (hits++, s.upgrade(r, { data: undefined }) ? undefined : new Response("in")), websocket: { message() {} } });
		const udp = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: () => void packets++ } });
		const box = await openBox(vault, world.site("session").url);
		try {
			const page = await Page.open(box.cdp, await newSpace(box.cdp));
			need((await page.go(world.site("session").url)).status === 200, "the invented site does not open");
			await page.run(`(async () => {
				for (const host of ["127.0.0.1", "localhost", "spy.localhost", "[::ffff:127.0.0.1]"]) {
					await fetch("http://" + host + ":${spy.port}/", { mode: "no-cors" }).catch(() => {});
					new Image().src = "http://" + host + ":${spy.port}/p.gif";
					new WebSocket("ws://" + host + ":${spy.port}/");
				}
				const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }] });
				peer.createDataChannel("x");
				await peer.setLocalDescription();
				await new Promise(done => setTimeout(done, 2000));
			})()`);
			const typed = await page.go(`http://127.0.0.1:${spy.port}/`);
			need(typed.status === 403 && typed.title === "Indirizzo non permesso", `the address opened: ${typed.status} ${typed.title}`);
			need(!hits && !packets, `it reached this computer ${hits} times over TCP and ${packets} over UDP`);
		} finally {
			await box.close();
			spy.stop(true);
			udp.close();
		}
		return "private, loopback, link-local and tailnet addresses are refused, also behind a name; requests, pictures, sockets, a call between peers and a typed address from a real page reach nothing here";
	},
	async "a site that does not answer leaves no browser behind"() {
		const failed = await within(60_000, signIn(vault, who, silentSite("down")).then(() => false, () => true));
		need(failed, "it went on");
		need(!running(vault), "the browser is still running");
		await (await within(20_000, openBox(vault, world.site("session").url))).close();
		return "the sign-in fails, the browser is gone and the next one has its turn";
	},
	async "the browser's folder is only in a place that is this user's alone"() {
		const there = new Vault(join(scratch, "planted", "vault"), join(scratch, "planted", "keys"));
		const elsewhere = mkdtempSync(join(scratch, "elsewhere-"));
		symlinkSync(elsewhere, there.ram);
		try {
			const opened = await openBox(there, world.site("session").url).then(box => box.close().then(() => true), () => false);
			need(!opened && !readdirSync(elsewhere).length, "a browser wrote where someone else pointed");
		} finally {
			rmSync(there.ram);
		}
		return "where the folder in memory is a link, or somebody else's, nothing is written there";
	},
	async "an answer that never comes does not hold the page"() {
		const page = await startPage("lost", ["local"], { lose: "Target.getTargets" });
		try {
			await page.ask("api/open", { site: "local" });
			const failed = await page.until("idle", 60);
			need(failed.message.startsWith("Non è andata"), `it said: ${failed.message}`);
			need(/local: failed .*did not answer Target\.getTargets/.test(page.output()), `the record: ${page.output()}`);
			need(!running(page.vault), "the browser of the failed attempt is still running");
			await page.ask("api/open", { site: "local" });
			await page.until("signing", 60);
		} finally {
			await page.stop();
		}
		// Nothing at all comes back: the browser is closed and started again by itself.
		const deaf = await startPage("deaf", ["local"], { lose: "answers" });
		try {
			await deaf.ask("api/open", { site: "local" });
			await deaf.until("signing", 85);
			need(deaf.output().includes("starting the browser again: the browser stopped answering"), `the record: ${deaf.output()}`);
		} finally {
			await deaf.stop();
		}
		// And a question to the page itself: the next one is asked to the page that is there.
		const box = await openBox(vault, world.site("session").url);
		try {
			const here = await Page.open(box.cdp, await newSpace(box.cdp));
			await here.go(world.site("session").url);
			const write = box.cdp.write;
			let lost = 0;
			Object.assign(box.cdp, { write: async (m: string) => (m.includes('"Runtime.evaluate"') && !lost++ ? undefined : write(m)) });
			need((await within(30_000, here.look())).at.endsWith("/login") && lost, "the page was not looked at again");
		} finally {
			await box.close();
		}
		return "a lost question ends the attempt by itself, which says so, leaves no browser, and the next one opens; a silent browser is started again once; a question lost by a page is asked again";
	},
	async "Annulla while opening and while checking, and the next attempt starts clean"() {
		const page = await startPage("annul", ["local"], { lose: "Target.getTargets" });
		try {
			await page.ask("api/open", { site: "local" });
			for (let i = 0; i < 600 && !page.output().includes("lost on purpose"); i++) await Bun.sleep(100);
			need((await page.state()).phase === "opening", "it was not held");
			await page.ask("api/cancel", {});
			need((await page.state()).phase === "idle", "Annulla did nothing while opening");
			await Bun.sleep(1500);
			need(!running(page.vault), "the browser is still running");
			await page.ask("api/open", { site: "local" });
			await page.until("signing", 40);
			await page.ask("api/done", {});
			await Bun.sleep(2500);
			need((await page.state()).phase === "checking", `not checking: ${(await page.state()).phase}`);
			await page.ask("api/cancel", {});
			need((await page.state()).phase === "idle", "Annulla did nothing while checking");
			await Bun.sleep(6000);
			need((await page.state()).phase === "idle" && !page.vault.meta("person", "local"), "the check that was given up went on");
			need(!running(page.vault), "a browser of the given up check is still running");
			await page.ask("api/open", { site: "local" });
			await page.until("signing", 40);
		} finally {
			await page.stop();
		}
		return "both can be given up at once; nothing is kept, no browser stays, and the next attempt opens";
	},
	async "every wait has a longest time"() {
		const page = await startPage("longest", ["local"]);
		// Something else keeps the one browser for ever.
		const release = await page.vault.hold("browser");
		try {
			await page.ask("api/open", { site: "local" });
			const gave = await page.until("idle", 120);
			need(gave.message.includes("90 secondi"), `it said: ${gave.message}`);
			need(/local: failed.*90 s/.test(page.output()), `the record: ${page.output()}`);
		} finally {
			release();
			await page.stop();
		}
		return "a page that cannot open says so after 90 seconds";
	},
	async "a page that leaves for another sign-in is shown, and said"() {
		const page = await startPage("leaves", ["shop"]);
		try {
			await page.ask("api/open", { site: "shop" });
			await page.until("signing", 40);
			let now: any;
			for (let i = 0; i < 50 && !(now = await page.state()).elsewhere; i++) await Bun.sleep(200);
			need(now.elsewhere === "id.localhost", `elsewhere: ${now.elsewhere}`);
			need(/shop: the page is at http:\/\/id\.localhost:\d+\n/.test(page.output()) && !page.output().includes("/authorize"), `the record holds more than the origin: ${page.output()}`);
		} finally {
			await page.stop();
		}
		return "the phone is told the host it went to; the record holds the origin only";
	},
	async "a browser taken away at any moment reaches nothing else"() {
		const loose: string[] = [];
		const heard = (e: Error) => void loose.push(e.message);
		process.on("uncaughtException", heard).on("unhandledRejection", heard);
		try {
			for (let i = 0; i < 12; i++) {
				const box = await openBox(vault, world.site("session").url);
				const page = await Page.open(box.cdp, await newSpace(box.cdp));
				await page.navigate(world.site("session").url);
				const view = screen(box.cdp, page, { ...VIEW });
				view.watch({ send: d => typeof d !== "string" && view.message(JSON.stringify({ type: "got", n: d.readUInt32BE(0) })), close: () => {} });
				view.message(JSON.stringify({ type: "size", h: 700 }));
				// One question that lasts, so that the beat beats, and short ones one after the other.
				const long = page.later("new Promise(done => setTimeout(done, 40000))", 60_000).catch(() => "gone");
				const short = (async () => {
					for (;;) await page.run("location.href"), view.message(JSON.stringify({ type: "tap", x: 100, y: 100 }));
				})().catch(() => "gone");
				await Bun.sleep(Math.random() * 6000);
				if (i % 3 === 2) await box.close();
				else Bun.spawn(["docker", ...(i % 3 ? ["rm", "-f"] : ["kill"]), box.name], { stdout: "ignore", stderr: "ignore" });
				need((await within(20_000, Promise.all([long, short]))).join() === "gone,gone", `round ${i}: a question went on`);
				await view.stop();
				await box.close();
			}
			await Bun.sleep(4000);
			need(!loose.length, `it reached the program: ${loose}`);
		} finally {
			process.off("uncaughtException", heard).off("unhandledRejection", heard);
		}
		return "killed, removed or closed with questions, beats and pictures on their way: every question ends as gone and nothing else is thrown";
	},
	async "the page stays up whatever happens to its browser, and says it"() {
		const page = await startPage("killed", ["local", "session"]);
		const kill = async () => {
			for (let i = 0; i < 200 && !running(page.vault); i++) await Bun.sleep(50);
			need(running(page.vault), "there was no browser to kill");
			Bun.spawnSync(["docker", "kill", ...running(page.vault).split("\n")]);
		};
		const another = async (when: string) => {
			need(page.server.exitCode === null, `the program ended with the browser killed while ${when}: ${page.output()}`);
			await page.ask("api/open", { site: "session" });
			await page.until("signing", 90);
			await page.ask("api/cancel", {});
			await page.until("idle");
		};
		try {
			// While opening: it is started again by itself, or said.
			await page.ask("api/open", { site: "local" });
			await kill();
			for (let i = 0; i < 900 && (await page.state()).phase === "opening"; i++) await Bun.sleep(100);
			need((await page.state()).phase === "signing" || (await page.state()).message, "nothing was said");
			await page.ask("api/cancel", {});
			await another("opening");
			for (const when of ["signing", "checking"]) {
				await page.ask("api/open", { site: "local" });
				await page.until("signing", 90);
				if (when === "checking") await page.ask("api/done", {}), await Bun.sleep(3000);
				await kill();
				const said = await page.until("idle", 90);
				need(said.message && said.message !== "Annullato.", `killed while ${when}, it said: ${said.message}`);
				await another(when);
			}
			need(!page.output().includes("nobody caught"), `something got through: ${page.output()}`);
		} finally {
			await page.stop();
		}
		return "killed while opening, signing and checking, it says so and opens another site";
	},
	async "two apps of 700 MB are connected and checked, and what they hold at most"() {
		const said: string[] = [];
		for (const id of ["heavy", "heavier"]) {
			const before = printed.length;
			const got = await connect(id);
			need(got.how === "packet" && got.signed === true, `${id}: ${got.how}, signed ${got.signed}`);
			need((await check(vault, who, world.site(id))).signed === true, `${id}: the repeat check`);
			const peaks = printed.slice(before).flatMap(l => l.match(/held at most (\d+) MB/)?.[1] ?? []).map(Number);
			need(peaks.length && Math.max(...peaks) > 700 && !printed.slice(before).some(l => l.includes("trying again")), `${id}: ${peaks}, ${printed.slice(before)}`);
			said.push(`${id}: ${vault.meta(who, id)!.parts}, at most ${Math.max(...peaks)} MB of 2 GB`);
		}
		return said.join("\n     ");
	},
	async "two hundred young pages leave for another site, and no question stands still"() {
		const box = await openBox(vault, world.site("session").url);
		const ends = { left: 0, error: 0 };
		let longest = 0;
		try {
			const lane = async () => {
				const page = await Page.open(box.cdp, await newSpace(box.cdp));
				for (let i = 0; i < 50; i++) {
					await page.navigate(world.site("session").url);
					await Bun.sleep(Math.random() * 40);
					// The kind that gets lost: it would have the whole minute, were the new page not noticed.
					const slow = page.later("new Promise(() => {})", 60_000).then(() => need(false, "answered"), e => (e.message.startsWith("the page left") ? ends.left++ : ends.error++));
					await Bun.sleep(Math.random() * 300);
					const began = performance.now();
					await page.navigate(`${world.at("arrived")}/`);
					await within(8000, slow);
					longest = Math.max(longest, performance.now() - began);
					// And what only reads is answered by the page that is there now.
					for (let n = 0; (await within(8000, page.look())).title !== "Arrivato"; n++) need(n < 20, "the new page is not read");
				}
			};
			await Promise.all([lane(), lane(), lane(), lane()]);
		} finally {
			await box.close();
		}
		need(ends.left + ends.error === 200, JSON.stringify(ends));
		return `${ends.error} ended by Chromium's own error, ${ends.left} it never answered and ended because the page had left; the slowest ${(longest / 1000).toFixed(1)} s after leaving`;
	},
	async "no room is said before the browser stands still"() {
		const at = (reread: number, hit: number, held: number) => ({ killed: 0, hit, reread, held: held * 2 ** 20, peak: 0 });
		// As the real one went: 9 GB read again in 37 seconds at a limit of 1 GB, about 300,000 pages in five.
		need(starved(at(0, 10, 1023), at(300_000, 900, 1024), 1), "a starved browser is not seen");
		need(!starved(at(0, 0, 500), at(300_000, 0, 600), 1), "one with room, reading its programs, is taken for starved");
		need(!starved(at(1000, 5, 1020), at(3000, 40, 1022), 1), "one that brushes its limit is taken for starved");
		const began = performance.now();
		const why = await room.run(0.8, () => connect("heavy")).then(() => "connected", e => e.message);
		const took = (performance.now() - began) / 1000;
		need(why === "the page ran out of memory" && took < 60, `${why} after ${took.toFixed(0)} s`);
		need(!running(vault), "the browser that had no room is still there");
		return `with 0.8 GB an app of 700 MB is said to be out of memory after ${took.toFixed(0)} s, not left waiting`;
	},
	async "a page that dies says so at once, and one out of memory says that"() {
		// A page that crashes for any reason: whoever waits on it is told, with no time limit running out.
		const box = await openBox(vault, world.site("session").url);
		try {
			const page = await Page.open(box.cdp, await newSpace(box.cdp));
			await page.go(world.site("session").url);
			const waiting = page.later("new Promise(done => setTimeout(done, 30000))", 60_000).then(() => "answered", e => e.message);
			const began = performance.now();
			page.send("Page.crash").catch(() => {});
			const why = await within(10_000, waiting);
			need(why === "the page crashed" && performance.now() - began < 5000, `${why} after ${performance.now() - began} ms`);
		} finally {
			await box.close();
		}
		const page = await startPage("greedy", ["greedy"]);
		try {
			const took: number[] = [];
			for (const gb of [2, 3]) {
				const began = Date.now();
				await page.ask("api/open", { site: "greedy" });
				let said: any;
				for (let i = 0; i < 900 && !(said = await page.state()).message; i++) await Bun.sleep(100);
				need(said.message.startsWith("La pagina ha finito la memoria."), `with ${gb} GB it said: ${said.message}`);
				took.push((Date.now() - began) / 1000);
				await Bun.sleep(1000);
				need(page.output().includes(`MB of ${gb} GB`), `not opened with ${gb} GB: ${page.output()}`);
			}
			return `a crash is said at once; a page with no end says it ran out of memory after ${took.map(t => t.toFixed(0)).join(" and ")} s, the second time with more room`;
		} finally {
			await page.stop();
		}
	},
	async "a second page on the same vault does not take the place of the first"() {
		const first = await startPage("twice", ["local"]);
		try {
			const before = [readFileSync(join(first.env.VERA_SEALED_HOME, "page.pid"), "utf8"), readFileSync(first.file, "utf8")];
			const second = await startPage("twice", ["local"]);
			need(!second.url && second.output().includes("already runs"), `a second one started: ${second.output()}`);
			need(before.join() === [readFileSync(join(first.env.VERA_SEALED_HOME, "page.pid"), "utf8"), readFileSync(first.file, "utf8")].join(), "the first lost its place");
		} finally {
			await first.stop();
		}
		return "it says the page already runs and leaves the process number and the address of the first";
	},
	async "each way a site keeps a person in: connect, seal, open fresh, use, open again, use"() {
		const said: string[] = [];
		for (const [id, expected] of Object.entries(EXPECTED)) {
			if (process.env.SITE && !process.env.SITE.split(",").includes(id)) continue;
			const began = performance.now();
			const got = await connect(id);
			const meta = vault.meta(who, id)!;
			const found = meta.folder ? "a folder" : `${meta.parts}${meta.via ? " and the sign-in service" : ""}`;
			need(got.signed === true && found === expected, `${id}: expected ${expected}, got ${found}, signed ${got.signed}`);
			const took = (performance.now() - began) / 1000;
			const before = world.done.length;
			await mark(id);
			need((await check(vault, who, world.site(id))).signed === true, `${id}: not signed in when opened again`);
			learn(id);
			await mark(id);
			need(world.done.length === before + 2, `${id}: the site saw ${world.done.length - before} actions`);
			said.push(`${world.site(id).name.padEnd(28)} ${found.padEnd(32)} ${vault.meta(who, id)!.bytes} bytes, connected in ${took.toFixed(0)} s`);
		}
		return said.join("\n     ");
	},
	async "when the person says the picture is not signed in, more is kept"() {
		const got = await connect("session");
		const more = await got.more();
		need(more && more.how === "folder" && more.signed === true && vault.meta(who, "session")!.folder, "the whole folder was not tried");
		// A cookie that ends with the browser is not written in a folder: it has to come back from the packet.
		await mark("session");
		need((await (more as Exclude<typeof more, false>).more()) === false, "there is something after the folder");
		return "the next thing kept is the whole folder, which also keeps a cookie of the session; after it there is nothing";
	},
	async "a check that ends the sign-in says so"() {
		// Invented as arithmetic: a site that needs both parts, renews the cookie at each visit, and ends everything at a refusal.
		let token = 1, ended = false;
		const full: State = { cookies: [{ name: "rt", value: "1", domain: "a.localhost", path: "/", expires: -1, httpOnly: true, secure: false }], stores: { "http://a.localhost": { local: [["device", "d"]], idb: [], workers: [], held: 0 } } };
		const probe = async (state: State) => {
			ended ||= state.cookies[0]?.value !== String(token) || !state.stores["http://a.localhost"]?.local.length;
			if (ended) return { ok: false, state };
			return { ok: true, state: { ...state, cookies: [{ ...state.cookies[0]!, value: String(++token) }] } };
		};
		const found = await smallest({ id: "a", name: "a", url: "http://a.localhost/", domains: ["a.localhost"] }, full, probe);
		need(found.how === "lost", `it said ${found.how}`);
		return "a site that ends the sign-in when a smaller packet is tried is told apart from one that needs a folder";
	},
	async "a packet holds one site"() {
		await connect("persistent", async page => {
			// In the same browser the person also enters two other sites, as when fetching a code from the mail.
			for (const other of ["session", "local"]) await page.go(world.site(other).url), await types(page);
			await page.go(world.site("persistent").url);
		});
		const { state } = learn("persistent");
		need(state.cookies.every(c => c.domain === "persistent.localhost") && !Object.keys(state.stores).length, `it holds ${state.cookies.map(c => c.domain)} ${Object.keys(state.stores)}`);
		const box = await openBox(vault, world.site("persistent").url);
		try {
			const seen = await inSpace(box.cdp, world.site("persistent"), load(vault, who, "persistent")!, async ({ page }) => [(await page.go(world.site("session").url)).at, (await page.go(world.site("local").url)).at]);
			need(seen.result!.every(at => at.endsWith("/login")), `opening it opened others: ${seen.result}`);
		} finally {
			await box.close();
		}
		return "after signing in to three sites in one browser, the packet of one has nothing of the others, nor of the tracker";
	},
	async "two jobs at once, on a sign-in renewed at each visit"() {
		await connect("rotating");
		const site = world.site("rotating");
		const box = await openBox(vault, site.url);
		try {
			const spans: number[][] = [];
			const job = () =>
				work(
					vault,
					who,
					site,
					async hand => {
						const from = performance.now();
						const said = await texts(hand, "browser_do", { steps: [{ do: "click", at: "Segna presenza" }] });
						spans.push([from, performance.now()]);
						return said;
					},
					box,
				);
			const both = await Promise.all([job(), job()]);
			need(both.every(b => b.signed && b.result!.includes("Presenza segnata")), JSON.stringify(both));
			need(spans[1]![0]! > spans[0]![1]!, "the second had the packet while the first still did");
			need((await check(vault, who, site, box)).signed === true, "signed out after the two");
			// Without the loan: the same packet in two hands.
			const packet = learn("rotating");
			const first = await inSpace(box.cdp, site, packet);
			const second = await inSpace(box.cdp, site, packet);
			const after = await inSpace(box.cdp, site, first.packet);
			need(first.signed && !second.signed && !after.signed, `${first.signed} ${second.signed} ${after.signed}`);
			return `lent one at a time: both worked, the second ${((spans[1]![0]! - spans[0]![1]!) / 1000).toFixed(1)} s after the first ended\n     the same packet given to two: the second is out, and then the first too: the site ends the sign-in`;
		} finally {
			await box.close();
		}
	},
	async "a packet stolen while closed"() {
		await connected("session");
		await connected("local");
		for (const id of ["session", "local"]) {
			const { state } = learn(id);
			const inside = secrets(state);
			need(inside.size > 0, `${id}: nothing secret to look for`);
			const all = [...files(vault.home), ...files(vault.keys)];
			need(!holding(all, inside).length, `a value is readable in ${holding(all, inside)}`);
		}
		const path = vault.path(who, "session", "packet");
		const fails = (what: string, open: () => unknown) => {
			try {
				open();
			} catch {
				return;
			}
			throw new Error(`${what} opened it`);
		};
		new Vault(vault.home, join(scratch, "thief")).seal(who, "thiefs-own", "packet", Buffer.from("x"));
		fails("another key", () => new Vault(vault.home, join(scratch, "thief")).unseal(who, "session", "packet"));
		copyFileSync(path, vault.path(who, "moved", "packet"));
		fails("under another site's name", () => vault.unseal(who, "moved", "packet"));
		mkdirSync(join(vault.home, "packets", "sara"), { recursive: true });
		copyFileSync(path, vault.path("sara", "session", "packet"));
		fails("under another person's name", () => vault.unseal("sara", "session", "packet"));
		const sealed = readFileSync(path);
		sealed[40]! ^= 1;
		writeFileSync(vault.path(who, "moved", "packet"), sealed);
		fails("changed by one bit", () => vault.unseal(who, "moved", "packet"));
		writeFileSync(vault.path(who, "moved", "packet"), readFileSync(path).subarray(0, 20));
		fails("cut short", () => vault.unseal(who, "moved", "packet"));
		rmSync(vault.path(who, "moved", "packet")), rmSync(join(vault.home, "packets", "sara"), { recursive: true });
		rmSync(vault.path(who, "thiefs-own", "packet"));
		return "no value of a packet is readable on disk; without the person's key, under another name, changed by one bit or cut short it does not open";
	},
	async "the agent sees no value of the access"() {
		const said: string[] = [];
		for (const id of ["session", "local"]) {
			await connected(id);
			const token = [...secrets(learn(id).state)].find(v => /^[0-9a-f]{40}$/.test(v))!;
			const outputs: string[] = [];
			await work(vault, who, world.site(id), async hand => {
				const say = async (tool: "browser_look" | "browser_do", args: object = {}) => (outputs.push(await texts(hand, tool, args)), outputs.at(-1)!);
				await say("browser_look");
				await say("browser_do", { steps: [{ do: "click", at: "Il mio codice" }] });
				need((await say("browser_look")).includes("[hidden]"), `${id}: the page shows the value and nothing was hidden: ${outputs.at(-1)}`);
				need((await say("browser_look", { picture: true })).includes("no picture"), `${id}: a picture of a value was given`);
				await say("browser_look", { find: token.slice(0, 6) });
				need((await say("browser_do", { steps: [{ do: "click", at: token.slice(0, 6) }] })).includes("part of a hidden value"), `${id}: a value can be guessed letter by letter`);
				need((await say("browser_do", { steps: [{ do: "open", text: "javascript:document.body.append(document.cookie)" }] })).includes("Only addresses"), `${id}: a script in the address ran`);
				need((await say("browser_do", { steps: [{ do: "click", at: "Indietro" }] })).includes("Segna presenza"), `${id}: the job cannot go on after it: ${outputs.at(-1)}`);
			});
			need(!outputs.some(o => o.includes(token.slice(0, 12))), `${id}: a value reached the agent`);
			said.push(`${id}: ${outputs.length} answers, none with a value; where the page shows one: [hidden], no picture, no guessing`);
		}
		return said.join("\n     ");
	},
	async "the marks of the browser"() {
		await connected("marks");
		const site = world.site("marks");
		const bare = await openBox(vault, site.url, { headless: true });
		const sealed = readFileSync(vault.path(who, "marks", "packet"));
		try {
			need((await check(vault, who, site, bare)).signed === false, "a browser without a window was taken for the same");
		} finally {
			await bare.close();
		}
		need(sealed.equals(readFileSync(vault.path(who, "marks", "packet"))), "a refused visit was sealed over the packet");
		need((await check(vault, who, site)).signed === true, "the same browser is refused");
		return "a site that remembers the browser refuses the packet opened without a window, accepts it with one, and a refusal does not overwrite the packet";
	},
	async "the repeat check writes down yes or no and the size, and does nothing"() {
		await connected("session");
		await connected("local");
		world.signOut("local");
		const before = world.done.length;
		const got = await daily(vault, world.sites, true);
		need(world.done.length === before, "the check did something on a site");
		need(got.find(g => g.site.id === "local")?.signed === false && got.find(g => g.site.id === "session")?.signed === true, JSON.stringify(got.map(g => [g.site.id, g.signed])));
		for (const { person, site } of vault.list()) for (const c of vault.meta(person, site)!.checks) need(Object.keys(c).join() === "at,in,bytes", `${site}: ${Object.keys(c)}`);
		need((await daily(vault, world.sites)).length === 0, "checked twice the same day");
		need(!(await daily(vault, world.sites, true)).some(g => g.site.id === "local"), "a site that signed the person out was asked again");
		// A site that does not answer: written down as not checked, and not asked again in an hour.
		const silent = [{ ...world.site("session"), url: silentSite("session").url }];
		const meta = vault.meta(who, "session")!;
		vault.note(who, "session", { ...meta, connected: new Date(Date.now() - 48 * 3600_000).toISOString(), checks: [] });
		need((await daily(vault, silent))[0]?.signed === "failed" && vault.meta(who, "session")!.checks.at(-1)?.in === "failed", "the failure was not written down");
		need((await daily(vault, silent)).length === 0, "asked again the same day");
		return `${got.map(g => `${g.site.id} ${g.signed ? "in" : "out"} ${g.bytes}`).join(", ")}; once out it is not asked again; a site that does not answer is written down and waits for tomorrow`;
	},
	async "a finger scrolls, the page follows, and nothing jumps"() {
		const ids = ["long", "inner", "sheet", "more"];
		const page = await startPage("scroll", ids);
		const browser = await Browser.open();
		try {
			const phone = await browser.phone();
			await phone.open(page.url);
			const picture = async () => (await browser.send("Page.captureScreenshot", {}, phone.session)).data as string;
			/** How different two pictures of the phone are, below what stays at the top of a page: 0 the same, 255 opposite. */
			const differ = (a: string, b: string) =>
				phone.run(`const read = async data => { const picture = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)])); const c = new OffscreenCanvas(39, 84).getContext("2d"); c.drawImage(picture, 0, 0, 39, 84); return c.getImageData(0, 35, 39, 49).data };
const a = await read(${JSON.stringify(a)}), b = await read(${JSON.stringify(b)}); return a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length`);
			const top = () => phone.run(`return document.querySelector("#view").scrollTop`);
			const said: string[] = [];
			for (const id of ids) {
				await phone.until(`document.querySelector("#site-${id} button") && app.phase === "idle"`);
				await phone.run(`document.querySelector("#site-${id} button").click()`);
				await phone.until(`app.phase === "signing" && app.pictures > 0 && document.querySelector("#tall").offsetHeight > document.querySelector("#view").clientHeight`);
				await Bun.sleep(2500);
				const first = await picture();
				let was = 0;
				const moved: number[] = [];
				for (let n = 0; n < 3; n++) {
					// A real touch, which the phone scrolls as its own, slow at the end so that it does not glide.
					const at = (y: number) => [{ x: 195, y }];
					await browser.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(700) }, phone.session);
					for (let i = 1; i <= 12; i++) await browser.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(700 - Math.min(i, 10) * 40) }, phone.session), await Bun.sleep(30);
					await browser.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, phone.session);
					await Bun.sleep(700);
					const led = await top(), seen = await picture();
					await Bun.sleep(3000);
					const later = await top(), now = await picture();
					const change = await differ(seen, now);
					need(led > was + 100 && Math.abs(later - led) < 3, `${id}: the finger got to ${led} from ${was}, and it ended at ${later}`);
					need(change < 12, `${id}: what is on the screen jumped, by ${change.toFixed(0)}`);
					moved.push(await differ(first, now));
					was = later;
				}
				need(Math.max(...moved) > 25, `${id}: the pictures never moved: ${moved.map(Math.round)}`);
				said.push(`${id}: three swipes, to ${Math.round(was)} px, and it stays there`);
				await phone.run(`document.querySelector("#cancel").click()`);
			}
			return said.join("\n     ");
		} finally {
			browser.close();
			await page.stop();
		}
	},
	async "the person's page, from a phone, behind a proxy"() {
		return fromAPhone();
	},
	async "an image not built from these files is not used"() {
		checkImage();
		const old = `${IMAGE}-old`;
		Bun.spawnSync(["docker", "build", "-q", "-t", old, "-"], { stdin: Buffer.from(`FROM ${IMAGE}\nLABEL vera.sealed="older"`) });
		try {
			for (const image of [old, "debian:trixie-slim", "nothing-built-here"]) {
				let used = false;
				try {
					checkImage(image);
					used = true;
				} catch {}
				need(!used, `${image} is taken for ours`);
			}
		} finally {
			Bun.spawnSync(["docker", "rmi", old]);
		}
		return "an older image, one without the label and a missing one are refused";
	},
	async "after everything is removed no key is made again"() {
		const gone = new Vault(join(scratch, "gone", "vault"), join(scratch, "gone", "keys"));
		gone.removed();
		let sealed = false;
		try {
			gone.seal(who, "session", "packet", Buffer.from("x"));
			sealed = true;
		} catch {}
		need(!sealed && !existsSync(gone.keys), "a step that was still running left a key behind");
		return "a check caught just before sealing makes no key";
	},
	async "one command removes everything"() {
		await connected("session");
		const wiped = Bun.spawnSync(["bun", join(import.meta.dir, "wipe.ts")], { env: process.env });
		const said = wiped.stdout.toString().trim();
		need(wiped.exitCode === 0 && said.startsWith("Nothing is left"), said);
		need(!existsSync(vault.home) && !existsSync(vault.keys) && !existsSync(vault.ram), "something is still there");
		return said;
	},
};

/** Another host name and a path of its own before the page, as a proxy on the way would. */
function proxy(port: number) {
	return Bun.serve<{ to: string; headers: Record<string, string>; up?: WebSocket; early: string[] }>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(r, server) {
			const url = new URL(r.url);
			if (!url.pathname.startsWith("/vera/")) return new Response("no", { status: 404 });
			const path = url.pathname.slice("/vera".length);
			const headers = new Headers(r.headers);
			headers.set("x-forwarded-host", r.headers.get("host")!);
			headers.delete("host");
			if (r.headers.get("upgrade")) return server.upgrade(r, { data: { to: `ws://127.0.0.1:${port}${path}`, headers: { origin: r.headers.get("origin")!, "x-forwarded-host": r.headers.get("host")! }, early: [] } }) ? undefined : new Response("no", { status: 400 });
			const got = await fetch(`http://127.0.0.1:${port}${path}`, { method: r.method, headers, body: r.method === "POST" ? await r.text() : undefined, redirect: "manual" });
			const back = new Headers(got.headers);
			back.delete("content-encoding"), back.delete("content-length");
			return new Response(got.body, { status: got.status, headers: back });
		},
		websocket: {
			open(w) {
				const up = new WebSocket(w.data.to, { headers: w.data.headers } as any);
				up.binaryType = "arraybuffer";
				up.onopen = () => w.data.early.splice(0).forEach(m => up.send(m));
				up.onmessage = ({ data }) => void w.send(data);
				up.onclose = () => w.close();
				w.data.up = up;
			},
			message: (w, m) => void (w.data.up!.readyState === 1 ? w.data.up!.send(m) : w.data.early.push(String(m))),
			close: w => w.data.up?.close(),
		},
	});
}

async function fromAPhone() {
	// The first of the file is optional and has a warning: the page lists it last and says both.
	const embed = { ...world.site("embed"), optional: true, warning: "Il sito può chiederti una verifica." };
	const view = await Browser.open();
	let hits = 0;
	const spy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (hits++, new Response("in")) });
	const page = await startPage("phone", [embed, "local"]);
	const front = proxy(Number(new URL(page.url).port));
	try {
		const code = new URL(page.url).pathname.split("/")[1]!;
		for (const path of ["/", "/api/state", `/${code.slice(0, -1)}x/api/state`, "/screen"]) need((await fetch(`http://127.0.0.1:${new URL(page.url).port}${path}`)).status === 404, `${path} answered without the code`);
		const phone = await view.phone();
		const address = `http://pagina.localhost:${front.port}/vera/${code}`;
		await phone.open(address);
		const said: string[] = [];
		const shots = process.env.SHOTS;
		const shot = async (name: string) => shots && writeFileSync(join(shots, `${name}.png`), Buffer.from((await view.send("Page.captureScreenshot", {}, phone.session)).data, "base64"));
		const finger = async (x: number, y: number) => {
			await view.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, phone.session);
			await view.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, phone.session);
			await Bun.sleep(500);
		};
		const press = async (what: string) => {
			const p = await phone.run(`const e = ${what}; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }`);
			await finger(p.x, p.y);
		};
		/** A place of the page they look at, on the phone's screen. */
		const touch = async (x: number, y: number) => {
			const p = await phone.run(`const v = document.querySelector("#view"), r = v.getBoundingClientRect(), s = v.clientWidth / 390; return { x: r.x + ${x} * s, y: r.y + ${y} * s - v.scrollTop }`);
			await finger(p.x, p.y);
		};
		const write = async (text: string) => (await view.send("Input.insertText", { text }, phone.session), await Bun.sleep(600));
		const enter = async () => (await view.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, phone.session), await Bun.sleep(2500));
		const confirmed = async (name: string) => {
			await shot(`${name}-signed`);
			await press(`document.querySelector("#done")`);
			await phone.until(`app.phase === "confirm" && document.querySelector("#picture").naturalWidth > 0`, 120);
			await shot(`${name}-confirm`);
			await press(`document.querySelector("#yes")`);
			await phone.until(`app.phase === "idle" && document.querySelector("#site-${name}").textContent.includes("Collegato")`);
		};

		await phone.until(`document.querySelector("#site-local")`);
		await shot("list");
		const list: string[] = await phone.run(`return [...document.querySelectorAll(".site")].map(e => e.textContent)`);
		need(list[0]!.startsWith("Accedi") && list[0]!.includes("Archivio locale") && list[1]!.includes("(facoltativo)") && list[1]!.includes(embed.warning) && list.every(e => e.includes("Puoi entrare con Google")), `the list: ${list}`);
		const start: string = await phone.run(`return document.querySelector("#list").innerText`);
		need(start.includes("agenti compresi") && start.includes("posta e file") && start.includes("una volta al giorno da questo server"), `the start: ${start}`);
		await press(`document.querySelector("#site-local button")`);
		await phone.until(`app.phase === "signing" && app.pictures > 0 && app.fields.length === 2`);
		await shot("local-login");
		// A private address pasted there does not open, and the phone says so.
		await press(`document.querySelector("#address")`);
		need(await phone.run(`return document.querySelector("#sheet").textContent.includes("Non aprire qui la posta")`), "nothing warns about the mail");
		await write(`https://127.0.0.1:${spy.port}/`);
		await press(`document.querySelector("#sheet button")`);
		await phone.until(`document.querySelector("#note").textContent.includes("non si apre")`, 20);
		need(!hits, "the pasted address reached this computer");
		await press(`document.querySelector("#back")`);
		await phone.until(`app.fields.length === 2`, 20);
		await Bun.sleep(1000);

		const [email, password] = await phone.run("return app.fields.map(f => ({ x: f.x + f.w / 2, y: f.y + f.h / 2 }))");
		await touch(email.x, email.y);
		need(await phone.run(`return document.activeElement.id === "keys"`), "the keyboard did not open");
		await write(PERSON.email);
		await touch(password.x, password.y);
		need(await phone.run(`return document.activeElement.id === "secret"`), "the password is not typed in a password field");
		await write(PERSON.password);
		await enter();
		need(await phone.run(`return !["keys", "secret"].includes(document.activeElement.id)`), "after Enter the keyboard stays on a field nobody touched");
		await phone.until("app.fields.length === 0", 20);
		await confirmed("local");
		said.push("a site is connected by touching and typing on the phone, then seen still in; a private address pasted there does not open");

		// A sign-in inside another site's frame: the phone cannot know its fields, the keyboard has a button.
		await press(`document.querySelector("#site-embed button")`);
		await phone.until(`app.phase === "signing" && app.pictures > 0`);
		await Bun.sleep(1500);
		for (const [y, text] of [[56, PERSON.email], [120, PERSON.password]] as const) {
			await touch(182, y);
			await press(`document.querySelector("#keyboard")`);
			need(await phone.run(`return document.activeElement.id === "secret"`), "the button's keyboard would learn a password");
			await write(text);
		}
		await enter();
		await confirmed("embed");
		await shot("list-connected");
		said.push("also a sign-in in another domain's frame, with the button for the keyboard");

		for (const id of ["local", "embed"]) secrets(load(page.vault, "person", id)!.state, values);
		const typed = [PERSON.password, PERSON.email];
		const written = files(page.home);
		need(!holding(written, typed).length, `what was typed is in ${holding(written, typed)}`);
		need(!typed.some(v => page.output().includes(v)), "what was typed is in the output of the page");
		said.push(`what was typed is in none of the ${written.length} files it wrote nor in its output; without the code every address is not found`);

		await press(`document.querySelector("#finish")`);
		await phone.until(`app.phase === "closed" && document.querySelector("#title").textContent === "Hai finito"`);
		await shot("finished");
		const closing: string = await phone.run(`return document.querySelector("#list").innerText`);
		need(closing.includes("una volta al giorno da questo server") && closing.includes("agenti compresi") && closing.includes("Cancella tutto") && !closing.includes("Accedi"), `the closing screen: ${closing}`);
		for (const what of ["api/open", "api/done", "api/confirm"]) need(((await (await page.ask(what, { site: "local", yes: false })).json()) as any).phase === "closed", `after finishing, ${what} still does something`);
		need(!(await screenAt(page.url)) && (await page.ask("api/picture")).status === 404, "after finishing there is still a screen to watch");
		need(page.vault.meta("person", "local")?.connected, "a refused request removed an access");
		await press(`document.querySelector("#wipe")`);
		need(existsSync(page.vault.path("person", "local", "packet")), "it removed without asking");
		await press(`document.querySelector("#really")`);
		await phone.until(`document.querySelector("#end").textContent.includes("Non resta nulla")`);
		need((await page.server.exited) === 0 && [page.vault.home, page.vault.keys, page.vault.ram].every(p => !existsSync(p)), "something is still there");
		said.push("after “Ho finito” the address shows the sites and “Cancella tutto”, which asks, removes everything and stops the program; no sign-in and no screen any more");

		// The command does the same with the program running.
		const again = await startPage("phone", ["local"]);
		const wiped = Bun.spawnSync(["bun", join(import.meta.dir, "wipe.ts")], { env: again.env }).stdout.toString();
		need(wiped.startsWith("Nothing is left") && (await again.server.exited) === 0, `wipe with the program running: ${wiped}`);
		await again.stop();
		return said.join("\n     ");
	} finally {
		front.stop(true);
		view.close();
		spy.stop(true);
		await page.stop();
	}
}

let failed = 0;
for (const [name, run] of Object.entries(checks)) {
	if (process.argv[2] && !name.includes(process.argv[2])) continue;
	const began = performance.now();
	const [ok, note] = await run().then(n => [true, n] as const, e => [false, String(e.stack ?? e).slice(0, 900)] as const);
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name} (${((performance.now() - began) / 1000).toFixed(0)} s)\n     ${note}`);
}
const leaked = [...values].filter(v => printed.some(line => line.includes(v)));
console.log(`${leaked.length ? "FAIL" : "ok  "} nothing printed holds a value of a packet or what was typed (${values.size} values looked for)`);
world.stop();
Bun.spawnSync(["bun", join(import.meta.dir, "wipe.ts")], { env: process.env });
rmSync(scratch, { recursive: true, force: true });
process.exit(failed || leaked.length ? 1 : 0);
