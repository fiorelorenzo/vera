/** Looks at a browser in a container from a phone, through a slow network, and uses it. `docker build -t vera-next-watch . && bun main.ts` */
import { Browser } from "../06-slow-network/browser";
import { network } from "../06-slow-network/network";
import { count, relay } from "./relay";
import { shop } from "./shop";

const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
const middle = (list: number[]) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)];
const docker = (...args: string[]) => Bun.spawnSync(["docker", ...args]).stdout.toString().trim();
const site = shop();
const boxes: string[] = [];
/** A browser of its own for this person, with a memory limit, started now. */
async function computer(url: string) {
	const name = `vera-next-watch-${process.pid}-${boxes.length}`;
	boxes.push(name);
	const began = performance.now();
	const port = 20000 + Math.floor(Math.random() * 20000);
	// Chrome's own walls between pages need this permission inside a container.
	docker("run", "-d", "--network", "host", "--name", name, "--memory", "1g", "--shm-size", "256m", "--security-opt", "seccomp=unconfined", "vera-next-watch", `--remote-debugging-port=${port}`, url);
	for (;;) {
		const socket = await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json()).then((v: any) => v.webSocketDebuggerUrl).catch(() => "");
		if (socket) return { name, socket, began, ready: performance.now() - began };
		if (performance.now() - began > 30_000) throw new Error(docker("logs", name).slice(-600));
		await Bun.sleep(30);
	}
}
/** What is added to the time and the speed of this computer. */
const ways = { "at home": { delay: 0, bytesPerSecond: Infinity }, "4G": { delay: 25, bytesPerSecond: 1_250_000 }, "a bad line": { delay: 150, bytesPerSecond: 50_000 } };
const view = await Browser.open();

async function look(url: string, way: keyof typeof ways) {
	const box = await computer(url);
	const screen = await relay(box.socket);
	const net = network(screen.port, ways[way]);
	const phone = await view.phone();
	const at = performance.now();
	await phone.open(`http://127.0.0.1:${await net.listen()}/`);
	await phone.until("app.pictures > 0 && app.fields !== undefined");
	return { box, screen, phone, first: box.ready + performance.now() - at };
}
/** A finger, as Chrome gives it to a page. */
async function touch(phone: any, x: number, y: number) {
	await view.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, phone.session);
	await view.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, phone.session);
}
const where = (screen: any, what: string) => screen.page("Runtime.evaluate", { expression: `(() => { const e = document.querySelector(${JSON.stringify(what)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`, returnByValue: true }).then((r: any) => r.result.value);

const checks: Record<string, () => Promise<string>> = {
	async "a touch and its effect"() {
		const said: string[] = [];
		for (const way of Object.keys(ways) as (keyof typeof ways)[]) {
			const { phone, screen, first, box } = await look(site.url, way);
			await Bun.sleep(1200);
			const p = await where(screen, "#switch");
			await Bun.sleep(800);
			const light = await screen.page("Runtime.evaluate", { expression: "(() => { const r = light.getBoundingClientRect(); return { x: r.x + 20, y: r.y + 20 } })()", returnByValue: true }).then((r: any) => r.result.value);
			const times: number[] = [];
			for (let i = 0; i < 9; i++) {
				await phone.run(`window.effect = app.effect(${light.x}, ${light.y})`);
				await touch(phone, p.x, p.y);
				times.push(await phone.run("return await Promise.race([window.effect, new Promise(done => setTimeout(done, 8000, -1))])"));
				await Bun.sleep(350);
			}
			need(times.every(t => t > 0), `${way}: ${times.map(Math.round)}`);
			const memory = docker("stats", "--no-stream", "--format", "{{.MemUsage}}", box.name).split(" /")[0];
			said.push(`${way}: ${Math.round(middle(times))} ms, at worst ${Math.round(Math.max(...times))}; from nothing to the first picture ${(first / 1000).toFixed(1)} s; the browser takes ${memory}`);
			screen.stop();
		}
		return said.join("\n     ");
	},
	async "what a minute uses"() {
		const said: string[] = [];
		for (const [name, url, act] of [["a page that stands still", site.url, null], ["reading, one long scroll every 3 seconds", site.url, "scroll"], ["a page that never stops moving", `${site.url}/moving`, null]] as const)
			for (const way of ["4G", "a bad line"] as const) {
				const { phone, screen } = await look(url, way);
				await Bun.sleep(1500);
				const before = { ...count };
				const end = Date.now() + 15_000;
				while (Date.now() < end) {
					if (!act) { await Bun.sleep(500); continue; }
					await view.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: 600 }] }, phone.session);
					for (let y = 580; y > 150; y -= 30) await view.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y }] }, phone.session), await Bun.sleep(16);
					await view.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, phone.session);
					await Bun.sleep(2500);
				}
				said.push(`${name}, ${way}: ${(((count.bytes - before.bytes) * 4) / 1e6).toFixed(1)} MB, ${((count.pictures - before.pictures) / 15).toFixed(1)} pictures a second`);
				screen.stop();
			}
		return said.join("\n     ");
	},
	async "a form is filled in"() {
		const { phone, screen, box } = await look(site.url, "4G");
		docker("exec", "-u", "0", box.name, "sh", "-c", "mkdir -p /files && echo 'prezzi 2027' > /files/listino.txt");
		await Bun.sleep(1000);
		const go = async (what: string) => {
			const p = await where(screen, what);
			await Bun.sleep(900);
			await touch(phone, p.x, p.y);
			await Bun.sleep(350);
		};
		await go("#name");
		need(await phone.run("return document.activeElement.id === 'keys'"), "the keyboard did not open");
		for (const c of "Niccolò Però") await view.send("Input.insertText", { text: c }, phone.session), await Bun.sleep(40);
		await phone.key("Backspace");
		await view.send("Input.insertText", { text: "ò" }, phone.session);
		await go("#notes");
		// A word that the keyboard is still composing, as Android and accents on a Mac do.
		for (const t of ["c", "ci", "cit", "citt", "citt`", "città"]) await view.send("Input.imeSetComposition", { text: t, selectionStart: t.length, selectionEnd: t.length }, phone.session), await Bun.sleep(50);
		await view.send("Input.insertText", { text: "città" }, phone.session);
		await view.send("Input.insertText", { text: " 😀 più tardi" }, phone.session);
		await go("#slot");
		await phone.until("!document.querySelector('#sheet').hidden");
		await phone.run("[...document.querySelectorAll('#sheet button')].find(b => b.textContent === 'Sera').click()");
		await go("#file");
		await phone.until("document.querySelector('#sheet').textContent.includes('Quale file')");
		await phone.run("document.querySelector('#sheet button').click()");
		await Bun.sleep(300);
		await go("#send");
		await phone.until("document.querySelector('#sheet').textContent.includes('Mando la richiesta')");
		await phone.run("document.querySelector('#sheet button').click()");
		for (let i = 0; i < 50 && !site.got.length; i++) await Bun.sleep(100);
		const wanted = { name: "Niccolò Però", notes: "città 😀 più tardi", when: "Sera", file: "listino.txt:prezzi 2027\n" };
		need(JSON.stringify(site.got[0]) === JSON.stringify(wanted), `the site got ${JSON.stringify(site.got)}`);
		screen.stop();
		return "accents, an emoji, a correction and a word composed by the keyboard arrive right; the list, the file and the question are drawn by the app";
	},
};
let failed = 0;
for (const [name, check] of Object.entries(checks)) {
	if (process.argv[2] && !name.includes(process.argv[2])) continue;
	const [ok, note] = await check().then(n => [true, n] as const, e => [false, String(e.stack ?? e).slice(0, 700)] as const);
	if (!ok) failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}\n     ${note}`);
}
view.close();
if (boxes.length) docker("rm", "-f", ...boxes);
site.stop();
process.exit(failed ? 1 : 0);
