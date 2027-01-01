/**
 * The view of trial 9, on the browser a person signs in with: the page leaves as pictures, touches and text come back.
 * A window a sign-in opens takes its place until it closes. Nothing that passes is written down.
 */
import type { Cdp } from "./box";
import { Page, type View } from "./space";

export type Watcher = { send(data: string | Buffer): unknown; close(): unknown };

/**
 * What moves when a finger does, at a place of the screen: the box under it that scrolls by itself, as in an app with a
 * bar that stays or a sheet over the page, and otherwise the page. Where the page itself is held still, its largest box.
 */
const PICK = `(x, y) => {
	const moves = e => e.scrollHeight > e.clientHeight + 1 && /auto|scroll|overlay/.test(getComputedStyle(e).overflowY);
	let under = document.elementFromPoint(x, y);
	while (under?.shadowRoot?.elementFromPoint(x, y) && under.shadowRoot.elementFromPoint(x, y) !== under) under = under.shadowRoot.elementFromPoint(x, y);
	for (let e = under; e && e !== document.body && e !== document.documentElement; e = e.parentElement ?? e.getRootNode().host) if (moves(e)) return e;
	const page = document.scrollingElement;
	if (page.scrollHeight > page.clientHeight + 1 && ![page, document.body].some(e => e && getComputedStyle(e).overflowY === "hidden")) return page;
	const area = e => e.clientWidth * e.clientHeight;
	return [...document.querySelectorAll("body *")].filter(moves).sort((a, b) => area(b) - area(a))[0] ?? page;
}`;
/** What in the page needs something of ours: a field needs the keyboard, a list of the system is drawn by the app. */
const FIELDS = (x: number, y: number) => `(() => {
	const box = globalThis.__box = (${PICK})(${x}, ${y}), page = box === document.scrollingElement, at = page ? scrollY : box.scrollTop;
	const tall = page ? box.scrollHeight : box.scrollHeight - box.clientHeight + innerHeight;
	const fields = [...document.querySelectorAll("input,textarea,select,[contenteditable]")].map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + at, w: r.width, h: r.height, kind: e.tagName === "SELECT" ? "list" : /^(checkbox|radio|button|submit|file|range|color|hidden)$/.test(e.type) ? "" : e.type === "password" ? "password" : "text", value: e.type === "password" ? "" : e.value ?? "" } }).filter(r => r.kind && r.w);
	return { tall, y: at, inside: !page, fields };
})()`;
/** Where what moves is now. */
const WHERE = `(!globalThis.__box?.isConnected || __box === document.scrollingElement ? scrollY : __box.scrollTop)`;
const KEYS: Record<string, number> = { Enter: 13, Backspace: 8, Tab: 9, Escape: 27 };

export function screen(cdp: Cdp, first: Page, view: View) {
	const pages = [first];
	const current = () => pages.at(-1)!;
	const page = (method: string, params: object = {}) => current().send(method, params);
	const watching = new Set<Watcher>();
	const tell = (m: object) => { for (const w of watching) w.send(JSON.stringify(m)); };
	const show = (n: number, y: number, data: string) => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(n);
		head.writeFloatBE(y, 4);
		const picture = Buffer.concat([head, Buffer.from(data, "base64")]);
		for (const w of watching) w.send(picture);
	};
	let dialog = false;
	const fields = async () => {
		if (dialog) return;
		const n = reached;
		const { result } = await page("Runtime.evaluate", { expression: FIELDS(finger.x, finger.y), returnByValue: true }).catch(() => ({ result: {} }));
		if (!result.value) return;
		(inside = result.value.inside), (where = result.value.y);
		tell({ type: "page", n, ...result.value });
		if (result.value.tall !== tall) (tall = result.value.tall), clearTimeout(drawing), (drawing = setTimeout(far, 250));
	};
	let tall = 0, drawing: Timer | undefined;
	/** The last place a finger touched, the middle of the screen before that. `inside`: what moves is a box of the page. */
	let finger = { x: view.width / 2, y: view.height / 2 }, inside = false, where = 0;
	/** The whole page, small. The phone scrolls it at once, by itself, and the sharp picture covers it when it arrives. */
	const far = async () => {
		if (dialog || !watching.size) return;
		const { data } = await photograph({ format: "jpeg", quality: 25, captureBeyondViewport: true, clip: { x: 0, y: 0, width: view.width, height: Math.min(tall, 9000), scale: 0.4 } }).catch(() => ({ data: "" }));
		if (data) show(0, 0, data);
	};
	/** Only the last place asked counts: those in between are already past on the phone. */
	let goal = -1, going = false, asked = 0, reached = 0;
	const go = async () => {
		if (going) return;
		going = true;
		while (goal >= 0) {
			const y = goal, n = asked;
			goal = -1;
			// A picture of the way there is placed where it is going.
			where = y;
			await page("Runtime.evaluate", { expression: `(globalThis.__box?.isConnected ? __box : document.scrollingElement).scrollTo({ top: ${y}, behavior: "instant" }), ${WHERE}`, returnByValue: true }).then(({ result }) => (where = result.value ?? y), () => {});
			reached = n;
			// Whatever happens to the pictures on the way, the last one is of where the page is.
			clearTimeout(still);
			still = setTimeout(sharp, light && trip > 500 ? 1200 : 350);
		}
		going = false;
	};
	/** The phone speaks of places on the page, the browser of places on the screen. */
	const onScreen = async (y: number) => y - (((await page("Runtime.evaluate", { expression: WHERE, returnByValue: true })).result.value as number) || 0);
	let last = 0, soon: Timer | undefined;
	/** A touch and a photograph never at the same time: see trial 9. */
	let turn: Promise<unknown> = Promise.resolve(), touched = 0;
	const alone = <T>(what: () => Promise<T>): Promise<T> => {
		const mine = turn.then(what);
		turn = mine.catch(() => {});
		return mine;
	};
	const photograph = async (params: object) => {
		while (Date.now() - touched < 500) await Bun.sleep(100);
		return alone(() => page("Page.captureScreenshot", params));
	};
	const flying = new Map<number, number>(), held: number[] = [];
	// As a video does: it starts light and becomes sharp as soon as the line shows it can.
	let light = true, trip = 400;
	const landed = (n: number) => {
		const left = flying.get(n);
		flying.delete(n);
		if (left) {
			trip = trip * 0.6 + (Date.now() - left) * 0.4;
			if (light ? trip < 300 : trip > 700) (light = !light), void start();
		}
		while (held.length && flying.size < (light ? 1 : 3)) void page("Page.screencastFrameAck", { sessionId: held.shift() }).catch(() => {});
	};
	let serial = 0;
	let still: Timer | undefined, drawn = 0;
	const sharp = async () => {
		if (dialog || !watching.size) return;
		const got = await Promise.all([photograph({ format: "jpeg", quality: light ? 40 : 55 }), page("Runtime.evaluate", { expression: WHERE, returnByValue: true })]).catch(() => null);
		if (!got) return;
		const [{ data }, { result }] = got;
		drawn = result.value;
		show(++serial, result.value, data);
	};
	/** One change of the text after the other, or two would cross. */
	let writing = Promise.resolve();
	const off = cdp.listen((method, p, session) => {
		if (method === "Target.targetCreated" && p.targetInfo.type === "page" && p.targetInfo.openerId) void opened(p.targetInfo.targetId);
		if (method === "Target.targetDestroyed") {
			const at = pages.findIndex(x => x.target === p.targetId);
			if (at > 0) pages.splice(at, 1), void shownAgain();
		}
		if (session !== current().session) return;
		if (method === "Page.screencastFrame") {
			// The browser says how far the page is, not a box inside it.
			drawn = inside ? where : (p.metadata.scrollOffsetY ?? 0);
			show(++serial, drawn, p.data);
			flying.set(serial, Date.now());
			// Chrome draws the next one when this is acknowledged: at once while there is room, otherwise when one arrives.
			held.push(p.sessionId);
			landed(-1);
			clearTimeout(soon);
			clearTimeout(still);
			still = setTimeout(sharp, light && trip > 500 ? 1200 : 350);
			if (Date.now() - last > 250) (last = Date.now()), void fields();
			else soon = setTimeout(fields, 120);
		}
		if (method === "Page.javascriptDialogOpening") (dialog = true), tell({ type: "question", text: p.message, kind: p.type });
	});
	/** In turn with touches and photographs: at the same time they stop each other. */
	const start = () =>
		alone(async () => {
			await page("Page.stopScreencast");
			held.length = 0;
			flying.clear();
			await page("Page.startScreencast", { format: "jpeg", quality: light ? 30 : 55, maxWidth: view.width * (light ? 1 : 2), maxHeight: view.height * (light ? 1 : 2) });
		}).catch(() => {});
	const shownAgain = async () => {
		(tall = 0), (dialog = false), (asked = reached = 0), (inside = false), (where = 0);
		if (!watching.size) return;
		await page("Page.bringToFront").catch(() => {});
		await start();
		await fields();
		await sharp();
	};
	const opened = async (target: string) => {
		await current().send("Page.stopScreencast").catch(() => {});
		const next = await Page.attach(cdp, target, view).catch(() => null);
		if (next) pages.push(next), await shownAgain();
	};
	const press = async (key: string) => {
		const windowsVirtualKeyCode = KEYS[key];
		if (!windowsVirtualKeyCode) return;
		await page("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode, ...(key === "Enter" && { text: "\r" }) });
		await page("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode });
	};
	const does: Record<string, (m: any) => unknown> = {
		got: m => landed(m.n),
		tap: async m => {
			touched = Date.now();
			await alone(async () => {
				const point = { x: Number(m.x), y: await onScreen(Number(m.y)), button: "left", clickCount: 1 };
				await page("Input.dispatchMouseEvent", { ...point, type: "mouseMoved", button: "none" });
				// A question of the page can hold the answer for long.
				const sent = Promise.all([page("Input.dispatchMouseEvent", { ...point, type: "mousePressed", buttons: 1 }), page("Input.dispatchMouseEvent", { ...point, type: "mouseReleased" })]);
				await Promise.race([sent.then(() => Bun.sleep(80)), Bun.sleep(400)]);
			});
			setTimeout(fields, 300);
		},
		scroll: m => ((goal = Math.max(0, Number(m.y))), (asked = Number(m.n)), go()),
		/** A finger came down here: what it will move is found before it moves. */
		finger: m => ((finger = { x: Number(m.x), y: Number(m.y) }), fields()),
		/** The keyboard of a phone rewrites what is already there, so what comes is which part changed, and into what. */
		edit: m =>
			(writing = writing.then(async () => {
				const { from, to, text, tail } = { from: Number(m.from), to: Number(m.to), text: String(m.text), tail: String(m.tail) };
				// A password is not shown to the phone, so what is typed there replaces what the field had.
				const place = m.fresh ? "e.select()" : `e.setSelectionRange(${from}, ${to})`;
				const { result } = await page("Runtime.evaluate", { expression: `(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; try { ${place}; return true } catch { return false } })()`, returnByValue: true });
				// Some fields have no place inside, and those of another site's frame cannot be reached: what follows the change is written again.
				if (m.fresh) return void (await page("Input.insertText", { text: text + tail }));
				if (!result.value) for (let i = 0; i < Number(m.after) + to - from; i++) await press("Backspace");
				if (result.value ? text : text + tail) await page("Input.insertText", { text: result.value ? text : text + tail });
				else if (result.value && to > from) await press("Backspace");
			}).catch(() => {})),
		key: m => (writing = writing.then(() => press(m.key)).catch(() => {})),
		list: async m => {
			const { result } = await page("Runtime.evaluate", { expression: `(() => { const e = document.elementFromPoint(${Number(m.x)}, ${Number(m.y)} - ${WHERE}); if (e?.tagName !== "SELECT") return null; globalThis.__list = e; return { at: e.selectedIndex, options: [...e.options].map(o => o.text) } })()`, returnByValue: true });
			if (result.value) tell({ type: "list", ...result.value });
		},
		chosen: m => page("Runtime.evaluate", { expression: `(() => { const e = globalThis.__list; e.selectedIndex = ${Number(m.at)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })) })()` }),
		answer: m => ((dialog = false), page("Page.handleJavaScriptDialog", { accept: !!m.yes })),
		size: async m => {
			view.height = Math.round(Math.min(1200, Math.max(400, Number(m.h) || 700)));
			await current().size(view);
			tall = 0;
			await start();
			await fields();
			await sharp();
		},
		back: async () => {
			const h = await page("Page.getNavigationHistory");
			if (h.currentIndex) await page("Page.navigateToHistoryEntry", { entryId: h.entries[h.currentIndex - 1].id });
		},
		/** A link received by mail is pasted here. Only pages of the web; the gate refuses the private ones. */
		open: async m => {
			if (!/^https?:\/\//i.test(String(m.url))) return tell({ type: "note", text: "Si aprono solo indirizzi che iniziano con https:// o http://." });
			const { errorText } = await page("Page.navigate", { url: String(m.url) });
			if (errorText) tell({ type: "note", text: "Questo indirizzo non si apre: non risponde, o è di una rete privata." });
		},
	};
	return {
		/** The pictures start when the phone has said how tall it is. */
		watch(w: Watcher) {
			watching.add(w);
			asked = reached = 0;
			(light = true), (trip = 400);
		},
		unwatch(w: Watcher) {
			watching.delete(w);
			if (!watching.size) void page("Page.stopScreencast").catch(() => {});
		},
		message(raw: string) {
			// What a gesture asks of a browser that has gone, or a gesture that cannot be read, is let go.
			void (async () => {
				const m = JSON.parse(raw);
				await does[m.type]?.(m);
			})().catch(() => {});
		},
		/** Before the browser is asked anything else: no more pictures. */
		async stop() {
			off();
			watching.clear();
			clearTimeout(still), clearTimeout(soon), clearTimeout(drawing);
			await turn;
			await page("Page.stopScreencast").catch(() => {});
		},
	};
}
