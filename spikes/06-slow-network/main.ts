/** Uses the app from a phone through a bad network, and measures what the person waits for. `bun main.ts` */
import { Browser } from "./browser";
import { network } from "./network";
import { serve } from "./server";

const need = (ok: unknown, why: string) => {
	if (!ok) throw new Error(why);
};
const { server, events, stop } = serve();
const net = network(server.port!);
const at = `http://127.0.0.1:${await net.listen()}`;
const chrome = await Browser.open();
const phone = await chrome.phone();
const ms = (n: number) => `${Math.round(n)} ms`;
const middle = (list: number[]) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)];
const worst = (list: number[]) => Math.max(...list);
/** 300 ms more there and back, about 3G speed. */
const slow = () => Object.assign(net.way, { delay: 150, bytesPerSecond: 50_000 });
const fast = () => Object.assign(net.way, { delay: 0, bytesPerSecond: Infinity });
/** The app itself is already installed on a real phone: only what it asks for passes through the bad network. */
const open = async (talk = "t3") => {
	fast();
	await phone.open(`${at}/?talk=${talk}`);
	await phone.until("document.readyState !== 'loading'");
	slow();
	await phone.until("window.app?.times.opened");
};
const online = () => phone.until("app.online && app.seen > 0", 40);
const kept = () => phone.run(`return [...document.querySelectorAll("#list p")].map(p => [p.dataset.n, p.dataset.key, p.textContent, p.className])`);

const checks: Record<string, () => Promise<string>> = {
	async "a known conversation opens at once"() {
		await open();
		await online();
		const first = await phone.run("return [app.times.recent - app.times.opened, app.times.joined - app.times.opened]");
		need((await kept()).length === 40, "the first opening shows something twice");
		const times: number[] = [];
		for (let i = 0; i < 7; i++) {
			await open(`t${i}`);
			need((await kept()).length === 40, "the conversation is not there");
			times.push(await phone.run("return app.times.opened - performance.getEntriesByType('navigation')[0].responseEnd"));
		}
		need(worst(times) < 500, `opening: ${times.map(ms)}`);
		return `${ms(middle(times))}, at worst ${ms(worst(times))}, with 2,000 messages kept on the phone. On a new phone the open conversation takes ${ms(first[0])} and the whole copy ${ms(first[1])}`;
	},
	async "a message is shown when it is sent"() {
		await open();
		await online();
		const times: { shown: number; safe: number }[] = [];
		for (let i = 0; i < 12; i++) times.push(await phone.run(`return app.send("hello ${i}")`));
		await phone.until("!document.querySelector('.waiting')");
		need(worst(times.map(t => t.shown)) < 100, `shown: ${times.map(t => ms(t.shown))}`);
		return `on the screen in ${ms(middle(times.map(t => t.shown)))}, at worst ${ms(worst(times.map(t => t.shown)))}; written on the phone in ${ms(middle(times.map(t => t.safe)))}`;
	},
	async "nothing is lost or repeated when the network comes and goes"() {
		await open("t5");
		await online();
		const from = events.length;
		const cuts = (async () => {
			for (let i = 0; i < 8; i++) {
				await Bun.sleep(500 + Math.random() * 700);
				if (i % 3 === 2) net.freeze(true), await Bun.sleep(2500), net.freeze(false);
				else net.cut();
			}
		})();
		for (let i = 0; i < 40; i++) await phone.run(`await app.send("number ${i}")`), await Bun.sleep(180);
		await cuts;
		await phone.until("!document.querySelector('.waiting')", 60);
		await Bun.sleep(1500);
		const mine = events.slice(from).filter(e => e.who === "person").map(e => e.text);
		const wanted = Array.from({ length: 40 }, (_, i) => `number ${i}`);
		need(JSON.stringify(mine) === JSON.stringify(wanted), `the server has ${mine}`);
		await phone.until(`app.seen === ${events.length}`, 30);
		const numbers = await phone.run(`const r = indexedDB.open("app"); await new Promise(d => r.onsuccess = d); const k = r.result.transaction("event").objectStore("event").getAllKeys(); await new Promise(d => k.onsuccess = d); return k.result;`);
		need(numbers.length === events.length && numbers.every((n: number, i: number) => n === i + 1), "the copy on the phone has a hole");
		return `40 messages sent during 8 interruptions, 2 of them silent: all arrived once and in order, and the copy on the phone is complete`;
	},
	async "written in a tunnel, sent after the app was closed"() {
		await open("t6");
		await online();
		net.freeze(true);
		const { shown } = await phone.run(`return app.send("from the tunnel")`);
		await phone.shut();
		net.freeze(false);
		need(!events.some(e => e.text === "from the tunnel"), "it had left already");
		await open("t6");
		need((await kept()).at(-1)[2] === "from the tunnel", "it is not shown after opening again");
		await phone.until("!document.querySelector('.waiting')", 30);
		need(events.filter(e => e.text === "from the tunnel").length === 1, "it did not arrive once");
		return `shown in ${ms(shown)}, still there when the app is opened again, sent by itself, once`;
	},
	async "the terminal answers under the fingers"() {
		const type = async (text: string) => {
			for (const c of text) await phone.key(c), await Bun.sleep(90);
		};
		const result: number[][] = [];
		for (const predict of [false, true]) {
			await open("t7");
			await online();
			await phone.run(`app.term.predict = ${predict}; app.terminal()`);
			await phone.until("app.term.text.endsWith('$ ')");
			await type("e");
			await Bun.sleep(900);
			await phone.run("app.times.keys = []");
			await type("cho hello from the phone");
			await Bun.sleep(1200);
			result.push(await phone.run("return app.times.keys"));
			await phone.key("Enter");
			await phone.until("/hello from the phone\\nhello from the phone\\n\\$ $/.test(app.term.text) && !app.term.guess");
		}
		const [plain, guessed] = result;
		need(middle(guessed) < 40 && middle(plain) > 280, `keys: ${plain.map(ms)} and ${guessed.map(ms)}`);
		// A wrong key, corrected before the computer has answered.
		await type("e");
		await Bun.sleep(900);
		await type("cho rihgt");
		for (let i = 0; i < 3; i++) await phone.key("Backspace"), await Bun.sleep(60);
		await type("ght");
		await phone.key("Enter");
		await phone.until("/\\nright\\n\\$ $/.test(app.term.text)");
		// Nothing typed where the computer does not repeat it.
		await type("read -s -p 'Password: ' x; echo ${#x}");
		await phone.key("Enter");
		await phone.until("/Password: $/.test(app.term.text)");
		const seen = phone.run(`const s = document.querySelector("#screen"); let all = ""; const end = performance.now() + 2500; while (performance.now() < end) { all += s.textContent.slice(-12) + "|"; await new Promise(requestAnimationFrame); } return all;`);
		await type("Sekret");
		const all = await seen;
		need(!/Se|ek|kr|re|et\|/.test(all.replaceAll("Password: ", "")), "part of a password was shown");
		await phone.key("Enter");
		await phone.until("/: 6\\n\\$ $/.test(app.term.text)");
		// The connection falls in the middle of a word.
		await type("echo one ");
		net.cut();
		await type("two three");
		await phone.key("Enter");
		await phone.until("/\\none two three\\n\\$ $/.test(app.term.text)", 30);
		return `a key is on the screen in ${ms(middle(guessed))}, at worst ${ms(worst(guessed))}, against ${ms(middle(plain))} waiting for the computer; a correction, a password and a fall of the network in the middle of a word end well`;
	},
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
	if (process.argv[2] && !name.includes(process.argv[2])) continue;
	const [ok, note] = await check().then(n => [true, n] as const, e => [false, String(e.stack ?? e).slice(0, 700)] as const);
	if (!ok) failed++, net.freeze(false);
	console.log(`${ok ? "ok  " : "FAIL"} ${name}\n     ${note}`);
}
chrome.close();
stop();
process.exit(failed ? 1 : 0);
