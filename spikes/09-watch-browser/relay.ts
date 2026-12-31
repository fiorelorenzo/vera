/** Between a browser and the person who looks at it. The page leaves as pictures and nothing else; what the person does comes back as gestures. */
import { join } from "node:path";
import { Cdp } from "../07-agent-browser/chrome";

type Sent = { type: string; [k: string]: any };
export const count = { bytes: 0, pictures: 0 };

/** What in the page needs something of ours: a field needs the keyboard, a list of the system is drawn by the app. */
const FIELDS = `(() => ({ tall: document.documentElement.scrollHeight, y: scrollY, fields: [...document.querySelectorAll("input,textarea,select,[contenteditable]")].map(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, w: r.width, h: r.height, kind: e.tagName === "SELECT" ? "list" : /^(checkbox|radio|button|submit|file|range|color)$/.test(e.type) ? "" : e.type === "password" ? "password" : "text", value: e.type === "password" ? "" : e.value ?? "" } }).filter(r => r.kind && r.w) }))()`;

export async function relay(socket: string, size = { width: 390, height: 700 }) {
	const cdp = await Cdp.open(socket);
	const { targetInfos } = await cdp.send("Target.getTargets");
	const target = targetInfos.find((t: any) => t.type === "page").targetId;
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target, flatten: true });
	const page = (method: string, params: object = {}) => cdp.send(method, params, sessionId);
	const watching = new Set<Bun.ServerWebSocket<unknown>>();
	const tell = (m: Sent) => { for (const w of watching) w.send(JSON.stringify(m)); };
	let files = 0, dialog = false;
	await Promise.all([page("Page.enable"), page("DOM.enable"), page("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: true }), page("Emulation.setTouchEmulationEnabled", { enabled: true }), page("Page.setInterceptFileChooserDialog", { enabled: true })]);
	const fields = async () => {
		if (dialog) return;
		const n = reached;
		const { result } = await page("Runtime.evaluate", { expression: FIELDS, returnByValue: true }).catch(() => ({ result: {} }));
		if (!result.value) return;
		tell({ type: "page", n, ...result.value });
		if (result.value.tall !== tall) (tall = result.value.tall), clearTimeout(drawing), (drawing = setTimeout(far, 250));
	};
	let tall = 0, drawing: Timer | undefined;
	/** The whole page, small. The phone scrolls it at once, by itself, and the sharp picture covers it when it arrives. */
	const far = async () => {
		if (dialog || !watching.size) return;
		const { data } = await photograph({ format: "jpeg", quality: 25, captureBeyondViewport: true, clip: { x: 0, y: 0, width: size.width, height: Math.min(tall, 9000), scale: 0.4 } }).catch(() => ({ data: "" }));
		if (!data) return;
		const picture = Buffer.concat([Buffer.alloc(8), Buffer.from(data, "base64")]);
		for (const w of watching) w.send(picture);
		count.bytes += picture.length;
	};
	/** Only the last place asked counts: those in between are already past on the phone. */
	let goal = -1, going = false, asked = 0, reached = 0;
	const go = async () => {
		if (going) return;
		going = true;
		while (goal >= 0) {
			const y = goal, n = asked;
			goal = -1;
			await page("Runtime.evaluate", { expression: `scrollTo({ top: ${y}, behavior: "instant" })` }).catch(() => {});
			reached = n;
			// Whatever happens to the pictures on the way, the last one is of where the page is.
			clearTimeout(still);
			still = setTimeout(sharp, light && trip > 500 ? 1200 : 350);
		}
		going = false;
	};
	/** The phone speaks of places on the page, the browser of places on the screen. */
	const onScreen = async (y: number) => y - (((await page("Runtime.evaluate", { expression: "scrollY", returnByValue: true })).result.value as number) || 0);
	let last = 0, soon: Timer | undefined;
	// A few pictures may be on the way together, so a long line does not make them rare. More would arrive old.
	/**
	 * A touch and a photograph never at the same time. While Chrome takes one it changes the scale of the page, and a touch
	 * in that moment lands at half the distance, on something else.
	 */
	let turn: Promise<unknown> = Promise.resolve(), touched = 0;
	const alone = <T>(what: () => Promise<T>): Promise<T> => {
		const mine = turn.then(what);
		turn = mine.catch(() => {});
		return mine;
	};
	/** After the last touch, so that nobody waits for a photograph. */
	const photograph = async (params: object) => {
		while (Date.now() - touched < 500) await Bun.sleep(100);
		return alone(() => page("Page.captureScreenshot", params));
	};
	const flying = new Map<number, number>(), held: number[] = [];
	// As a video does: it starts light and becomes sharp as soon as the line shows it can. On a slow one a sharp picture comes when all stops.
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
		const got = await Promise.all([photograph({ format: "jpeg", quality: light ? 40 : 55 }), page("Runtime.evaluate", { expression: "scrollY", returnByValue: true })]).catch(() => null);
		if (!got) return;
		const [{ data }, { result }] = got;
		// On a good line the last picture was already sharp, unless it was lost on the way.
		if (!light && Math.abs(result.value - drawn) < 1) return;
		drawn = result.value;
		const head = Buffer.alloc(8);
		head.writeUInt32BE(++serial);
		head.writeFloatBE(result.value, 4);
		const picture = Buffer.concat([head, Buffer.from(data, "base64")]);
		for (const w of watching) w.send(picture);
		count.bytes += picture.length;
	};
	/** One change of the text after the other, or two would cross. */
	let writing = Promise.resolve();
	cdp.on = (method, p) => {
		if (method === "Page.screencastFrame") {
			const data = Buffer.from(p.data, "base64");
			const head = Buffer.alloc(8);
			head.writeUInt32BE(++serial);
			head.writeFloatBE(p.metadata.scrollOffsetY ?? 0, 4);
			drawn = p.metadata.scrollOffsetY ?? 0;
			for (const w of watching) w.send(Buffer.concat([head, data]));
			flying.set(serial, Date.now());
			// Chrome draws the next one when this is acknowledged: at once while there is room, otherwise when one arrives.
			held.push(p.sessionId);
			landed(-1);
			count.bytes += data.length + 8;
			count.pictures++;
			clearTimeout(soon);
			clearTimeout(still);
			still = setTimeout(sharp, light && trip > 500 ? 1200 : 350);
			if (Date.now() - last > 250) (last = Date.now()), void fields();
			else soon = setTimeout(fields, 120);
		}
		if (method === "Page.javascriptDialogOpening") (dialog = true), tell({ type: "question", text: p.message, kind: p.type });
		if (method === "Page.fileChooserOpened") (files = p.backendNodeId), tell({ type: "file" });
	};
	/** In turn with touches and photographs: at the same time they stop each other. */
	const start = () =>
		alone(async () => {
			await page("Page.stopScreencast");
			held.length = 0;
			flying.clear();
			await page("Page.startScreencast", { format: "jpeg", quality: light ? 30 : 55, maxWidth: size.width * (light ? 1 : 2), maxHeight: size.height * (light ? 1 : 2) });
		}).catch(() => {});
	const does: Record<string, (m: any) => unknown> = {
		got: m => landed(m.n),
		tap: async m => {
			touched = Date.now();
			await alone(async () => {
				const point = [{ x: m.x, y: await onScreen(m.y) }];
				// The click comes after the answer to the last event: a question of the page can hold that answer for long.
				const sent = Promise.all([page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point }), page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })]);
				await Promise.race([sent.then(() => Bun.sleep(80)), Bun.sleep(400)]);
			});
		},
		scroll: m => ((goal = Math.max(0, Number(m.y))), (asked = Number(m.n)), go()),
		/** The keyboard of a phone rewrites what is already there: a word completed, an accent added. So what comes is which part changed, and into what. */
		edit: m =>
			(writing = writing.then(async () => {
				const { from, to, text } = { from: Number(m.from), to: Number(m.to), text: String(m.text) };
				const { result } = await page("Runtime.evaluate", { expression: `(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; try { e.setSelectionRange(${from}, ${to}); return true } catch { return false } })()`, returnByValue: true });
				// Some fields, for mails or numbers, have no place inside: there everything after the change is written again.
				if (!result.value) for (let i = 0; i < Number(m.after) + to - from; i++) await does.key({ key: "Backspace" });
				if (result.value ? text : text + m.tail) await page("Input.insertText", { text: result.value ? text : text + m.tail });
				else if (result.value && to > from) await does.key({ key: "Backspace" });
			}).catch(() => {})),
		key: async m => {
			const code = { Enter: 13, Backspace: 8 }[m.key as "Enter"];
			await page("Input.dispatchKeyEvent", { type: "keyDown", key: m.key, code: m.key, windowsVirtualKeyCode: code, ...(m.key === "Enter" && { text: "\r" }) });
			await page("Input.dispatchKeyEvent", { type: "keyUp", key: m.key, code: m.key, windowsVirtualKeyCode: code });
		},
		list: async m => {
			const { result } = await page("Runtime.evaluate", { expression: `(() => { const e = document.elementFromPoint(${Number(m.x)}, ${Number(m.y)} - scrollY); if (e?.tagName !== "SELECT") return null; globalThis.__list = e; return { at: e.selectedIndex, options: [...e.options].map(o => o.text) } })()`, returnByValue: true });
			if (result.value) tell({ type: "list", ...result.value });
		},
		chosen: m => page("Runtime.evaluate", { expression: `(() => { const e = globalThis.__list; e.selectedIndex = ${Number(m.at)}; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })) })()` }),
		answer: m => ((dialog = false), page("Page.handleJavaScriptDialog", { accept: !!m.yes })),
		file: async m => page("DOM.setFileInputFiles", { files: [m.path], backendNodeId: files }),
		size: async m => {
			size.height = Math.min(1600, Math.max(300, Number(m.h)));
			await page("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 2, mobile: true });
			await page("Emulation.setTouchEmulationEnabled", { enabled: true });
			tall = 0;
			await start();
			await fields();
		},
		open: m => page("Page.navigate", { url: m.url }),
	};
	const app = Bun.file(join(import.meta.dir, "phone.html"));
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (r, s) => (new URL(r.url).pathname === "/screen" ? (s.upgrade(r) ? undefined : new Response("no", { status: 400 })) : new Response(app, { headers: { "content-type": "text/html" } })),
		websocket: {
			/** The pictures start when the phone has said how tall it is. */
			open(w) {
				watching.add(w);
				asked = reached = 0;
				(light = true), (trip = 400);
			},
			message(w, raw) {
				const m = JSON.parse(String(raw));
				if (m.type === "ping") return void w.send(JSON.stringify({ type: "pong", at: m.at }));
				Promise.resolve(does[m.type]?.(m)).catch(() => {});
			},
			close(w) {
				watching.delete(w);
				if (!watching.size) void page("Page.stopScreencast").catch(() => {});
			},
		},
	});
	return { port: server.port!, page, stop: () => (server.stop(true), cdp.ws.close()) };
}
