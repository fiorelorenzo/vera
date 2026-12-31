/** Our own two tools for a browser: one looks, the other does several steps. The model gets text and never the connection. */
import { join } from "node:path";
import { Cdp } from "./chrome";

const inPage = await Bun.file(join(import.meta.dir, "page.js")).text();
const text = (description: string) => ({ type: "string", description });
export const handTools = [
	{
		name: "browser_look",
		description: "Shows the open page as text. What can be used has a number, such as [12 button Send].",
		parameters: { type: "object", properties: { find: text("Only the lines with these words"), from: { type: "number", description: "Line to continue from, on a long page" }, picture: { type: "boolean", description: "The page as a picture, 1200 by 800, when the text is not enough" } } },
	},
	{
		name: "browser_do",
		description:
			"Does one or more steps in the browser, in order, as a person would, then says what changed on the page. Give together all the steps you already know. It stops at the first that does not work.\n" +
			"`at` is the number of a thing on the page, or the words written on it when it has none, or a point of the picture such as 340,210.\n" +
			"open: goes to the address in `text`. click. write: replaces what is in the field with `text` (dates as 2027-01-31). choose: picks `text` in a list. drag: takes `at` to `to`. key: presses `text`, such as Enter or Escape. end: scrolls until nothing more appears. wait: until the words in `text` appear, 20 seconds at most. answer: replies `yes` or `no` in `text` to a question of the page. page: goes to the open page number `text`. back.",
		parameters: {
			type: "object",
			properties: {
				steps: {
					type: "array",
					items: { type: "object", properties: { do: { type: "string", enum: ["open", "click", "write", "choose", "drag", "key", "end", "wait", "answer", "page", "back"] }, at: { type: "string" }, to: { type: "string" }, text: { type: "string" } }, required: ["do"] },
				},
			},
			required: ["steps"],
		},
	},
];
/** The same, where something is known of the sites. */
export const learnedTools = handTools.map(t => (t.name === "browser_look" ? { ...t, parameters: { ...t.parameters, properties: { ...t.parameters.properties, known: text("Words, also similar ones, to find on which page of this site something is. Quicker than going through its menus") } } } : t));
type Step = { do: string; at?: string; to?: string; text?: string };
type Frame = { session: string; world: number; id: string; base: number; dx: number; dy: number };
type Tab = { target: string; session: string; dialog: string; busy: Map<string, { frame: string; loader: string }>; parts: Map<string, string> };
/** Something that learns from what is done on a site, and says what is known of a page. See spikes/10-learned-sites. */
export type Notes = { did(url: string, title: string, step: { do: string; kind?: string; name?: string }): void; about(url: string, names: string[]): string; search(url: string, words: string): string };
class Stop extends Error {}
const ROOM = 9000;

export class Hand {
	#tabs: Tab[] = [];
	#now!: Tab;
	#joining = Promise.resolve();
	#frames: Frame[] = [];
	#bases = new Map<string, number>();
	#seen: { url: string; lines: string[] } = { url: "", lines: [] };
	constructor(readonly cdp: Cdp, readonly notes?: Notes) {}

	static async start(socket: string, notes?: Notes) {
		const hand = new Hand(await Cdp.open(socket), notes);
		const { cdp } = hand;
		cdp.on = (method, p, session) => {
			const tab = hand.#tabs.find(t => t.session === session || [...t.parts.values()].includes(session));
			if (method === "Target.targetCreated" && p.targetInfo.type === "page") hand.#joining = hand.#joining.then(() => hand.#join(p.targetInfo.targetId)).catch(() => {});
			if (method === "Target.targetDestroyed") {
				hand.#tabs = hand.#tabs.filter(t => t.target !== p.targetId);
				if (hand.#now?.target === p.targetId) hand.#now = hand.#tabs.at(-1)!;
			}
			if (!tab) return;
			if (method === "Page.javascriptDialogOpening") tab.dialog = p.message;
			if (method === "Page.javascriptDialogClosed") tab.dialog = "";
			if (method === "Network.requestWillBeSent" && !/^(WebSocket|EventSource|Ping)$/.test(p.type)) tab.busy.set(p.requestId, { frame: p.frameId, loader: p.loaderId });
			if (/^Network\.(loadingFinished|loadingFailed)$/.test(method)) tab.busy.delete(p.requestId);
			if (method === "Target.attachedToTarget" && p.targetInfo.type === "iframe") {
				tab.parts.set(p.targetInfo.targetId, p.sessionId);
				// Its first request ends in another process, where nobody was listening yet.
				for (const [k, r] of tab.busy) if (r.frame === p.targetInfo.targetId) tab.busy.delete(k);
				void hand.#listen(p.sessionId);
			}
			// What the page before was still loading never ends.
			if (method === "Page.frameNavigated") for (const [k, r] of tab.busy) if (r.frame === p.frame.id && r.loader !== p.frame.loaderId) tab.busy.delete(k);
			if (method === "Target.detachedFromTarget") for (const [k, v] of tab.parts) if (v === p.sessionId) tab.parts.delete(k);
		};
		await cdp.send("Target.setDiscoverTargets", { discover: true });
		while (!hand.#now) await Bun.sleep(20);
		await hand.#joining;
		return hand;
	}
	async #listen(session: string) {
		const all = [["Page.enable"], ["Network.enable"], ["Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }]] as const;
		await Promise.all(all.map(([m, p]) => this.cdp.send(m, p, session))).catch(() => {});
	}
	async #join(target: string) {
		const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId: target, flatten: true });
		const tab: Tab = { target, session: sessionId, dialog: "", busy: new Map(), parts: new Map() };
		this.#tabs.push(tab);
		// The person would see the page that has just opened. One behind another does not move, so all believe they are in front.
		this.#now = tab;
		await this.#listen(sessionId);
		await this.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
	}
	/** Runs our own code in our own world of a frame. A question of the page stops everything, so it does not wait for it. */
	async #in(f: Frame, code: string): Promise<any> {
		const answer = this.cdp.send("Runtime.evaluate", { expression: code, contextId: f.world, returnByValue: true }, f.session);
		const asked = (async () => {
			while (!this.#now.dialog) await Bun.sleep(30);
			throw new Stop(this.#question());
		})();
		asked.catch(() => {});
		const { result, exceptionDetails } = await Promise.race([answer, asked]);
		if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		return result.value;
	}
	#question = () => `The page asks: "${this.#now.dialog}" Nothing else works until it has an answer.`;
	async #frame(id: string, session: string, dx: number, dy: number): Promise<Frame> {
		const base = this.#bases.get(id) ?? this.#bases.set(id, this.#bases.size * 1000).get(id)!;
		const { executionContextId: world } = await this.cdp.send("Page.createIsolatedWorld", { frameId: id, worldName: "agent" }, session);
		const f = { session, world, id, base, dx, dy };
		await this.#in(f, `${inPage.trimEnd().replace(/;$/, "")}(${base})`);
		return f;
	}
	/** The page and the pages inside it, wherever they run. */
	async #read() {
		const tab = this.#now;
		if (tab.dialog) throw new Stop(this.#question());
		this.#frames = [];
		const visit = async (id: string, session: string, dx: number, dy: number): Promise<any> => {
			const f = await this.#frame(id, session, dx, dy);
			this.#frames.push(f);
			const said = await this.#in(f, "agent.read()");
			for (const n of said.frames) {
				const { result } = await this.cdp.send("Runtime.evaluate", { expression: `agent.element?.(${n})`, contextId: f.world }, session).catch(() => ({ result: {} }));
				const place = await this.#in(f, `agent.where(${n})`);
				const child = result.objectId ? (await this.cdp.send("DOM.describeNode", { objectId: result.objectId }, session)).node.frameId : "";
				const inner = child ? await visit(child, tab.parts.get(child) ?? session, dx + place.left, dy + place.top).catch(() => null) : null;
				said.lines.splice(said.lines.indexOf(`\0${n}`), 1, ...(inner ? ["(page inside the page)", ...inner.lines, "(end of the inner page)"] : ["(a page inside the page that cannot be read)"]));
			}
			return said;
		};
		for (let tries = 0; ; tries++) {
			try {
				return await visit(tab.target, tab.session, 0, 0);
			} catch (e) {
				// The page changed while it was being read.
				if (e instanceof Stop || tries > 5) throw e;
				this.#frames = [];
				await Bun.sleep(150);
			}
		}
	}
	/** Until nothing loads and nothing moves, and never for long. */
	async #settle() {
		const end = Date.now() + 5000;
		await Bun.sleep(80);
		await this.#joining;
		while (Date.now() < end && !this.#now.dialog) {
			if (!this.#now.busy.size) {
				const f = await this.#frame(this.#now.target, this.#now.session, 0, 0).catch(() => null);
				if (f && (await this.#in(f, "document.readyState !== 'loading' && agent.quiet() > 180").catch(() => false))) return;
			}
			await Bun.sleep(50);
		}
	}
	async #has(f: Frame, at: string): Promise<boolean> {
		return this.#in(f, `agent.has(${JSON.stringify(at)})`).catch(e => {
			const many = String(e).match(/many:(\d+)/)?.[1];
			throw many ? new Stop(`"${at}" is written in ${many} places. Use the number of the right one.`) : e;
		});
	}
	async #find(at: string): Promise<{ f: Frame; x: number; y: number }> {
		const point = at.match(/^\(?(\d+)\s*,\s*(\d+)\)?$/);
		if (point) {
			await this.#read();
			return { f: this.#frames[0], x: Number(point[1]), y: Number(point[2]) };
		}
		for (const end = Date.now() + 3000; ; ) {
			await this.#read();
			for (const f of this.#frames) {
				if (!(await this.#has(f, at))) continue;
				// Frames move when the page around them scrolls: the place is taken after that.
				const p = await this.#in(f, `agent.place(${JSON.stringify(at)})`);
				if (p.other) throw new Stop(`${at} is no longer the same thing: now it says "${p.other}". Look at the page again.`);
				if (p.covered) throw new Stop(`"${at}" is covered by: ${p.covered}`);
				const before = [f.dx, f.dy];
				await this.#read();
				const again = this.#frames.find(g => g.id === f.id);
				if (!again) break;
				if (again.dx !== before[0] || again.dy !== before[1]) Object.assign(f, again);
				return { f: again, x: p.x + again.dx, y: p.y + again.dy };
			}
			if (Date.now() > end) throw new Stop(`"${at}" is not on this page.`);
			await Bun.sleep(150);
		}
	}
	async #mouse(type: string, x: number, y: number, held: boolean) {
		const sent = this.cdp.send("Input.dispatchMouseEvent", { type, x, y, button: held || type !== "mouseMoved" ? "left" : "none", buttons: held ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 }, this.#now.session);
		const tab = this.#now;
		await Promise.race([sent, (async () => { while (!tab.dialog) await Bun.sleep(20); })()]);
	}
	async #step(s: Step) {
		const { cdp } = this;
		const tab = this.#now;
		if (tab.dialog && s.do !== "answer") throw new Stop(this.#question());
		if (s.do === "open") {
			const { errorText } = await cdp.send("Page.navigate", { url: s.text }, tab.session);
			if (errorText) throw new Stop(`The page did not open: ${errorText}`);
		} else if (s.do === "back") {
			const h = await cdp.send("Page.getNavigationHistory", {}, tab.session);
			if (!h.currentIndex) throw new Stop("There is no page before this one.");
			await cdp.send("Page.navigateToHistoryEntry", { entryId: h.entries[h.currentIndex - 1].id }, tab.session);
		} else if (s.do === "answer") {
			if (!tab.dialog) throw new Stop("The page is not asking anything.");
			await cdp.send("Page.handleJavaScriptDialog", { accept: /^(yes|ok|true)$/i.test(s.text ?? "") }, tab.session);
			tab.dialog = "";
		} else if (s.do === "page") {
			const to = this.#tabs[Number(s.text ?? s.at) - 1];
			if (!to) throw new Stop(`There are ${this.#tabs.length} open pages.`);
			this.#now = to;
			await cdp.send("Target.activateTarget", { targetId: to.target });
		} else if (s.do === "key") {
			const codes: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, PageDown: 34, End: 35 };
			const key = { key: s.text, code: s.text, windowsVirtualKeyCode: codes[s.text ?? ""], ...(s.text === "Enter" && { text: "\r" }) };
			if (!key.windowsVirtualKeyCode) throw new Stop(`Keys: ${Object.keys(codes).join(", ")}`);
			await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...key }, tab.session);
			await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, tab.session);
		} else if (s.do === "end") {
			for (let n = 0, same = 0, was = -1; n < 40 && same < 2; n++) {
				await this.#read();
				const tall = await this.#in(this.#frames[0], "scrollTo(0, document.documentElement.scrollHeight), document.documentElement.scrollHeight");
				same = tall === was ? same + 1 : 0;
				was = tall;
				await this.#settle();
			}
		} else if (s.do === "wait") {
			const words = (s.text ?? "").toLowerCase();
			for (const until = Date.now() + 20_000; !(await this.#read()).lines.some((l: string) => l.toLowerCase().includes(words)); await Bun.sleep(300)) if (Date.now() > until) throw new Stop(`"${s.text}" did not appear in 20 seconds.`);
		} else {
			if (!s.at) throw new Stop(`${s.do} needs \`at\`.`);
			const { f, x, y } = await this.#find(s.at);
			const at = JSON.stringify(s.at);
			if (this.notes) {
				const here = await this.#in(this.#frames[0], "({ url: location.href, title: document.title })");
				this.notes.did(here.url, here.title, { do: s.do, ...(await this.#in(f, `agent.name(${at})`)) });
			}
			if (s.do === "drag") {
				if (!s.to) throw new Stop("drag needs `to`.");
				await this.#mouse("mouseMoved", x, y, false);
				await this.#mouse("mousePressed", x, y, true);
				const point = s.to.match(/^\(?(\d+)\s*,\s*(\d+)\)?$/);
				if (!point && !(await this.#has(this.#frames.find(g => g.id === f.id)!, s.to))) throw new Stop(`"${s.to}" is not on this page.`);
				const p = point ? { x: Number(point[1]) - f.dx, y: Number(point[2]) - f.dy } : await this.#in(this.#frames.find(g => g.id === f.id)!, `agent.where(${JSON.stringify(s.to)})`);
				for (let i = 1; i <= 10; i++) await this.#mouse("mouseMoved", x + ((p.x + f.dx - x) * i) / 10, y + ((p.y + f.dy - y) * i) / 10, true);
				await this.#mouse("mouseReleased", p.x + f.dx, p.y + f.dy, false);
				return;
			}
			const pointed = /^\(?\d+\s*,\s*\d+\)?$/.test(s.at);
			const kind = s.do === "click" ? "" : pointed ? "text" : await this.#in(f, `agent.kind(${at})`);
			if (kind === "list" || kind === "value") {
				const wrong = await this.#in(f, `agent.set(${at}, ${JSON.stringify(s.text ?? "")})`);
				if (wrong) throw new Stop(wrong);
				return;
			}
			if (s.do === "write" && kind !== "text") throw new Stop(`"${s.at}" is not a field to write in.`);
			await this.#mouse("mouseMoved", x, y, false);
			await this.#mouse("mousePressed", x, y, true);
			await this.#mouse("mouseReleased", x, y, false);
			if (s.do === "write") {
				if (pointed) await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2, commands: ["selectAll"] }, tab.session);
				else await this.#in(f, `agent.empty(${at})`);
				if (s.text) await cdp.send("Input.insertText", { text: s.text }, f.session);
				else await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }, f.session);
			}
			// A list made by the site opens like any other thing, then its line is clicked.
			if (s.do === "choose") {
				await this.#settle();
				await this.#step({ do: "click", at: s.text });
			}
		}
	}
	async look(a: { find?: string; from?: number; known?: string }) {
		const p = await this.#read();
		if (a.known && this.notes) return this.notes.search(p.url, a.known);
		const numbered = p.lines.map((l: string, n: number) => [n, l] as const);
		if (a.find) {
			const words = a.find.toLowerCase().split(/\s+/);
			const found = numbered.filter(([, l]: any) => words.every((w: string) => l.toLowerCase().includes(w)));
			return found.length ? found.map(([, l]: any) => l).join("\n").slice(0, ROOM) : "No line has these words.";
		}
		await this.#keep(p);
		return `${this.#show(p, a.from ?? 0)}${a.from ? "" : await this.#known(p.url)}`;
	}
	async #known(url: string) {
		if (!this.notes) return "";
		const names = await Promise.all(this.#frames.map(f => this.#in(f, "agent.names()").catch(() => [])));
		const about = this.notes.about(url, names.flat());
		return about && `\n\n${about}`;
	}
	async #keep(p: any) {
		this.#seen = { url: p.url, lines: p.lines };
		await Promise.all(this.#frames.map(f => this.#in(f, "agent.keep()").catch(() => {})));
	}
	#show(p: any, from = 0) {
		let out = "", n = from;
		for (; n < p.lines.length && out.length + p.lines[n].length < ROOM; n++) out += `${p.lines[n]}\n`;
		const more = n < p.lines.length ? `\n(${p.lines.length - n} more lines, from ${n})` : p.below > 60 ? "\n(the page goes on below and may load more while scrolling)" : "";
		return `${p.title} ${p.url}\n\n${out.trimEnd()}${more}`;
	}
	async do(a: { steps: Step[] }) {
		const pages = this.#tabs.length;
		let wrong = "", done = 0;
		for (const s of a.steps) {
			try {
				await this.#step(s);
				await this.#settle();
				done++;
			} catch (e) {
				wrong = e instanceof Stop ? e.message : `it did not work: ${(e as Error).message}`;
				break;
			}
		}
		const did = wrong ? `Done ${done} of ${a.steps.length} steps. Step ${done + 1}, ${a.steps[done].do} ${a.steps[done].at ?? a.steps[done].text ?? ""}: ${wrong}\n` : "Done.\n";
		if (this.#now.dialog) return wrong ? did : `${did}${this.#question()}`;
		const p = await this.#read();
		const opened = this.#tabs.length > pages ? `A new page opened. Open pages: ${this.#tabs.length}. This is number ${this.#tabs.indexOf(this.#now) + 1}.\n` : "";
		const old = new Set(this.#seen.lines);
		const fresh = p.lines.filter((l: string) => !old.has(l));
		const gone = this.#seen.lines.filter(l => !p.lines.includes(l));
		// The same words in another order: something moved, and only the whole page shows where.
		const moved = !fresh.length && !gone.length && this.#seen.lines.join("\n") !== p.lines.join("\n");
		const same = this.#seen.url === p.url && !moved && fresh.length + gone.length < p.lines.length * 0.6;
		await this.#keep(p);
		if (!same) return `${did}${opened}${this.#show(p)}${await this.#known(p.url)}`;
		if (!fresh.length && !gone.length) return `${did}Nothing changed on the page.`;
		return `${did}Changed on the page:\n${[...gone.slice(0, 15).map(l => `- ${l}`), ...fresh.map((l: string) => `+ ${l}`)].join("\n").slice(0, ROOM)}`;
	}
	async run(tool: string, args: any): Promise<object[]> {
		if (tool === "browser_look" && args.picture) {
			if (this.#now.dialog) return [{ type: "text", text: this.#question() }];
			const { data } = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 60, clip: { x: 0, y: 0, width: 1200, height: 800, scale: 1 }, captureBeyondViewport: false }, this.#now.session);
			return [{ type: "image", data, mimeType: "image/jpeg" }];
		}
		return [{ type: "text", text: await (tool === "browser_look" ? this.look(args) : this.do(args)) }];
	}
}
